import { useEffect, useMemo, useState } from 'react';
import type {
  CommitmentType,
  DisplayCurrency,
  HierarchyTreeResponse,
  ModelCatalogEntry,
} from '@agy/shared';
import {
  createCommitment,
  createRateCard,
  deleteCommitment,
  getModels,
  rebalanceBudget,
  upsertPeriodLock,
  type EnrichedCommitmentPool,
  type RebalanceBudgetResponse,
} from '../../api/client';
import { formatCurrency } from '../../utils/format';
import { formatMonthAndYear, formatMonthNameOnly, formatSummaryMoney } from '../finops/finopsFormat';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';

// ---------------------------------------------------------------------------
// 1. Close / Reopen Billing Month Dialog
// ---------------------------------------------------------------------------

export function PeriodCloseDialog({
  billingMonth,
  currentlyClosed,
  displayCurrency,
  exchangeRateToUsd,
  onClose,
  onCompleted,
}: {
  billingMonth: string;
  currentlyClosed: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onClose: () => void;
  onCompleted: () => void;
}) {
  const { pushToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const monthName = formatMonthNameOnly(billingMonth);
  const monthFull = formatMonthAndYear(billingMonth);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      const nextStatus = currentlyClosed ? 'open' : 'locked';
      const saved = await upsertPeriodLock({
        billingMonth,
        status: nextStatus,
        ...(displayCurrency ? { frozenCurrency: displayCurrency } : {}),
        ...(exchangeRateToUsd ? { frozenFxRate: exchangeRateToUsd } : {}),
      });
      pushToast({
        variant: 'success',
        title:
          nextStatus === 'locked' ? `${monthFull} closed` : `${monthFull} reopened`,
        description:
          nextStatus === 'locked' && saved.exportSha256
            ? `Exchange rate frozen (${saved.frozenCurrency}) with verification checksum ${saved.exportSha256.slice(0, 12)}…`
            : 'The month is open again for billing adjustments.',
      });
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the month status.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={currentlyClosed ? `Reopen ${monthFull}` : `Close ${monthFull}`}
      testId="period-close-dialog"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-confirm-period-lock"
            disabled={busy}
            onClick={() => void handleConfirm()}
            className={currentlyClosed ? 'ledger-btn-secondary' : 'ledger-btn-primary'}
          >
            {busy
              ? 'Updating…'
              : currentlyClosed
                ? `Reopen ${monthName}`
                : `Close ${monthName}`}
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
        {currentlyClosed ? (
          <p>
            Reopening {monthFull} allows billing adjustments and clears the closed state until you
            close the month again.
          </p>
        ) : (
          <p>
            Closing {monthFull} freezes the display currency exchange rate
            {displayCurrency && displayCurrency !== 'USD'
              ? ` (${displayCurrency} at ${exchangeRateToUsd ?? 1})`
              : ''}{' '}
            and creates a verification checksum for your finance export.
          </p>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 2. Rebalance Budget Dialog (with mandatory dry-run preview)
// ---------------------------------------------------------------------------

export function RebalanceBudgetDialog({
  tree,
  displayCurrency,
  exchangeRateToUsd,
  onClose,
  onApplied,
}: {
  tree: HierarchyTreeResponse | null;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onClose: () => void;
  onApplied: () => void;
}) {
  const { pushToast } = useToast();
  const fmtMoney = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);

  const buOptions = useMemo(
    () =>
      (tree?.organizations?.[0]?.businessUnits ?? [])
        .filter((b) => b.active && !b.policy.monthlyUncapped)
        .map((b) => ({
          id: b.buId,
          label: b.name,
          limitUsd: b.policy.monthlyUsdLimit,
          spendUsd: b.monthlySpendUsd,
          headroom: Math.max(0, b.policy.monthlyUsdLimit - b.monthlySpendUsd),
          utilPct: b.utilizationPct,
        })),
    [tree],
  );

  const teamOptions = useMemo(
    () =>
      (tree?.organizations?.[0]?.businessUnits ?? []).flatMap((b) =>
        b.teams
          .filter((t) => t.active && !t.policy.monthlyUncapped)
          .map((t) => ({
            id: t.teamId,
            label: `${b.name} / ${t.name}`,
            limitUsd: t.policy.monthlyUsdLimit,
            spendUsd: t.monthlySpendUsd,
            headroom: Math.max(0, t.policy.monthlyUsdLimit - t.monthlySpendUsd),
            utilPct: t.policy.monthlyUsdLimit > 0 ? (t.monthlySpendUsd / t.policy.monthlyUsdLimit) * 100 : 0,
          })),
      ),
    [tree],
  );

  const defaultLevel: 'bu' | 'team' = buOptions.length >= 2 ? 'bu' : 'team';
  const [level, setLevel] = useState<'bu' | 'team'>(defaultLevel);

  const activeOptions = level === 'bu' ? buOptions : teamOptions;

  const [fromScopeId, setFromScopeId] = useState(() => {
    const opts = defaultLevel === 'bu' ? buOptions : teamOptions;
    return [...opts].sort((a, b) => b.headroom - a.headroom)[0]?.id ?? '';
  });
  const [toScopeId, setToScopeId] = useState(() => {
    const opts = defaultLevel === 'bu' ? buOptions : teamOptions;
    const fromId = [...opts].sort((a, b) => b.headroom - a.headroom)[0]?.id ?? '';
    const byUtil = [...opts].sort((a, b) => b.utilPct - a.utilPct);
    return byUtil.find((o) => o.id !== fromId)?.id ?? opts[1]?.id ?? '';
  });
  const [amount, setAmount] = useState('250');
  const [reason, setReason] = useState('Shift unused monthly budget to a unit near its limit');
  const [preview, setPreview] = useState<RebalanceBudgetResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDryRun() {
    setError(null);
    const amt = Number(amount);
    if (!fromScopeId || !toScopeId || fromScopeId === toScopeId) {
      setError('Choose two different units or teams.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setError('Enter a positive amount to move.');
      return;
    }
    if (reason.trim().length < 3) {
      setError('Enter a short reason for the audit log.');
      return;
    }
    setPreviewing(true);
    try {
      const res = await rebalanceBudget({
        fromScopeType: level,
        fromScopeId,
        toScopeType: level,
        toScopeId,
        amountUsd: amt,
        reason: reason.trim(),
        dryRun: true,
      });
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : 'Could not preview this budget move.');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!preview) return;
    setError(null);
    setApplying(true);
    try {
      const applied = await rebalanceBudget({
        fromScopeType: preview.from.scopeType,
        fromScopeId: preview.from.scopeId,
        toScopeType: preview.to.scopeType,
        toScopeId: preview.to.scopeId,
        amountUsd: preview.amountUsd,
        reason: preview.reason,
        dryRun: false,
      });
      pushToast({
        variant: 'success',
        title: `Moved ${fmtMoney(applied.amountUsd)}`,
        description: `${applied.from.scopeName} to ${applied.to.scopeName}. Both monthly caps are updated.`,
      });
      onApplied();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Budget rebalance failed.');
    } finally {
      setApplying(false);
    }
  }

  return (
    <Dialog
      title="Rebalance monthly budget"
      testId="rebalance-budget-modal"
      busy={previewing || applying}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            disabled={previewing || applying}
            onClick={onClose}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-rebalance-preview"
            disabled={previewing || applying}
            onClick={() => void handleDryRun()}
            className="ledger-btn-secondary"
          >
            {previewing ? 'Checking…' : 'Preview change'}
          </button>
          <button
            type="button"
            data-testid="btn-rebalance-confirm"
            disabled={!preview || previewing || applying}
            onClick={() => void handleApply()}
            className="ledger-btn-primary"
          >
            {applying ? 'Moving…' : 'Confirm move'}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-body">
        <p className="text-small text-mid">
          Move unspent monthly cap between two units or two teams without changing the organization
          total.
        </p>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        {buOptions.length >= 2 && teamOptions.length >= 2 ? (
          <div className="flex items-center gap-3 text-small">
            <span className="font-medium text-mid">Move between</span>
            <div className="inline-flex rounded-lg border border-line bg-well p-0.5">
              <button
                type="button"
                onClick={() => {
                  setLevel('bu');
                  setFromScopeId(buOptions[0]?.id ?? '');
                  setToScopeId(buOptions[1]?.id ?? '');
                  setPreview(null);
                }}
                className={
                  level === 'bu'
                    ? 'rounded-md bg-card px-2.5 py-1 font-medium text-ink shadow-[var(--shadow-ledger)]'
                    : 'rounded-md px-2.5 py-1 font-medium text-mid hover:text-ink'
                }
              >
                Business units
              </button>
              <button
                type="button"
                onClick={() => {
                  setLevel('team');
                  setFromScopeId(teamOptions[0]?.id ?? '');
                  setToScopeId(teamOptions[1]?.id ?? '');
                  setPreview(null);
                }}
                className={
                  level === 'team'
                    ? 'rounded-md bg-card px-2.5 py-1 font-medium text-ink shadow-[var(--shadow-ledger)]'
                    : 'rounded-md px-2.5 py-1 font-medium text-mid hover:text-ink'
                }
              >
                Teams
              </button>
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rebalance-from" className="ledger-label">
              From
            </label>
            <select
              id="rebalance-from"
              data-testid="rebalance-from"
              value={fromScopeId}
              onChange={(e) => {
                setFromScopeId(e.target.value);
                setPreview(null);
              }}
              className="ledger-input"
            >
              <option value="">Choose source…</option>
              {activeOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label} ({formatCurrency(opt.limitUsd, 0)})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="rebalance-to" className="ledger-label">
              To
            </label>
            <select
              id="rebalance-to"
              data-testid="rebalance-to"
              value={toScopeId}
              onChange={(e) => {
                setToScopeId(e.target.value);
                setPreview(null);
              }}
              className="ledger-input"
            >
              <option value="">Choose destination…</option>
              {activeOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label} ({formatCurrency(opt.limitUsd, 0)})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="rebalance-amount" className="ledger-label">
              Amount (USD)
            </label>
            <input
              id="rebalance-amount"
              data-testid="rebalance-amount"
              type="number"
              min="1"
              step="1"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setPreview(null);
              }}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="rebalance-reason" className="ledger-label">
              Reason
            </label>
            <input
              id="rebalance-reason"
              data-testid="rebalance-reason"
              type="text"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setPreview(null);
              }}
              className="ledger-input"
            />
          </div>
        </div>

        {preview ? (
          <div
            data-testid="rebalance-dryrun-preview"
            className="space-y-2 border-t border-line pt-3 text-small"
          >
            <p className="font-semibold text-ink">
              Preview ({fmtMoney(preview.amountUsd)} moved)
            </p>
            <dl className="space-y-1.5 font-mono-tabular">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="font-sans text-mid">{preview.from.scopeName}</dt>
                <dd className="text-ink">
                  {fmtMoney(preview.from.previousMonthlyUsdLimit)} →{' '}
                  <strong>{fmtMoney(preview.from.newMonthlyUsdLimit)}</strong>
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="font-sans text-mid">{preview.to.scopeName}</dt>
                <dd className="text-ink">
                  {fmtMoney(preview.to.previousMonthlyUsdLimit)} →{' '}
                  <strong className="text-positive">
                    {fmtMoney(preview.to.newMonthlyUsdLimit)}
                  </strong>
                </dd>
              </div>
            </dl>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 3. Add Commitment Dialog
// ---------------------------------------------------------------------------

export function AddCommitmentDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { pushToast } = useToast();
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
              <option value="enterprise_commit">Enterprise spend commit</option>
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
              <option value="google">Google (Vertex AI)</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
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

// ---------------------------------------------------------------------------
// 4. Delete Commitment Confirmation Dialog
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 5. Add Rate Card Dialog (lazily loads model catalog only when opened)
// ---------------------------------------------------------------------------

export function AddRateCardDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { pushToast } = useToast();
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelId, setModelId] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(() => new Date().toISOString().slice(0, 10));
  const [discountPct, setDiscountPct] = useState('15');
  const [inputUsd, setInputUsd] = useState('1.50');
  const [outputUsd, setOutputUsd] = useState('7.50');
  const [pricingCategory, setPricingCategory] = useState('Committed');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getModels()
      .then((list) => {
        if (!active) return;
        setModels(list);
        if (list[0]) {
          setModelId(list[0].modelId);
          const disc = 0.15;
          setInputUsd((list[0].inputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
          setOutputUsd((list[0].outputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
        }
      })
      .catch(() => {
        // Fallback option below handles offline/failed catalog load gracefully.
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function applyDiscountForModel(nextModelId: string, nextDiscountStr: string) {
    const entry = models.find((m) => m.modelId === nextModelId);
    if (!entry) return;
    const disc = Math.max(0, Math.min(100, Number(nextDiscountStr) || 0)) / 100;
    setInputUsd((entry.inputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
    setOutputUsd((entry.outputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const targetId = modelId || models[0]?.modelId || 'gemini-4-hydrogen';
    const inRate = Number(inputUsd);
    const outRate = Number(outputUsd);
    const disc = Number(discountPct);
    if (!Number.isFinite(inRate) || !Number.isFinite(outRate) || inRate < 0 || outRate < 0) {
      setError('Enter valid non-negative rates per 1M tokens.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await createRateCard({
        modelId: targetId,
        effectiveFrom,
        inputUsdPer1m: inRate,
        outputUsdPer1m: outRate,
        contractedDiscountPct: Number.isFinite(disc) ? Math.max(0, Math.min(100, disc)) : 0,
        pricingCategory,
        note: note.trim() || null,
      });
      const label = models.find((m) => m.modelId === targetId)?.displayName ?? targetId;
      pushToast({
        variant: 'success',
        title: `Rate card saved for ${label}`,
        description: `Effective from ${effectiveFrom}.`,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save rate card.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="Add contracted rate card"
      testId="add-rate-card-dialog"
      busy={saving}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={saving} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            form="add-rate-card-form"
            data-testid="btn-save-rate-card"
            disabled={saving || loadingModels}
            className="ledger-btn-primary"
          >
            {saving ? 'Saving…' : 'Save rate card'}
          </button>
        </>
      }
    >
      <form id="add-rate-card-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rc-model" className="ledger-label">
              Model
            </label>
            <select
              id="rc-model"
              data-testid="rc-model"
              value={modelId || models[0]?.modelId || ''}
              onChange={(e) => {
                setModelId(e.target.value);
                applyDiscountForModel(e.target.value, discountPct);
              }}
              className="ledger-input"
            >
              {models.length > 0 ? (
                models.map((m) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName}
                  </option>
                ))
              ) : (
                <option value="gemini-4-hydrogen">Gemini 4 Hydrogen</option>
              )}
            </select>
          </div>
          <div>
            <label htmlFor="rc-effective-from" className="ledger-label">
              Effective from
            </label>
            <input
              id="rc-effective-from"
              type="date"
              required
              value={effectiveFrom}
              onChange={(e) => setEffectiveFrom(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label htmlFor="rc-discount" className="ledger-label">
              Discount (%)
            </label>
            <input
              id="rc-discount"
              data-testid="rc-discount"
              type="number"
              min="0"
              max="100"
              step="1"
              value={discountPct}
              onChange={(e) => {
                setDiscountPct(e.target.value);
                applyDiscountForModel(modelId || models[0]?.modelId || '', e.target.value);
              }}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="rc-input-usd" className="ledger-label">
              Input / 1M
            </label>
            <input
              id="rc-input-usd"
              type="number"
              min="0"
              step="any"
              required
              value={inputUsd}
              onChange={(e) => setInputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="rc-output-usd" className="ledger-label">
              Output / 1M
            </label>
            <input
              id="rc-output-usd"
              type="number"
              min="0"
              step="any"
              required
              value={outputUsd}
              onChange={(e) => setOutputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rc-category" className="ledger-label">
              Pricing category
            </label>
            <select
              id="rc-category"
              value={pricingCategory}
              onChange={(e) => setPricingCategory(e.target.value)}
              className="ledger-input"
            >
              <option value="Committed">Committed</option>
              <option value="Standard">Standard</option>
              <option value="Dynamic">Dynamic</option>
            </select>
          </div>
          <div>
            <label htmlFor="rc-note" className="ledger-label">
              Contract note
            </label>
            <input
              id="rc-note"
              type="text"
              placeholder="Enterprise agreement"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="ledger-input"
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
}
