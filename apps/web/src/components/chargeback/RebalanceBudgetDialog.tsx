import { useMemo, useState } from 'react';
import type { HierarchyTreeResponse } from '@agy/shared';
import { rebalanceBudget, type RebalanceBudgetResponse } from '../../api/client';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { Segmented } from '../ui/KpiTabs';
import { formatMoney } from '../viz';

/** Moves part of a monthly cap between two units or two teams. The change is always shown before it is made. */
export function RebalanceBudgetDialog({
  tree,
  onClose,
  onApplied,
}: {
  tree: HierarchyTreeResponse | null;
  onClose: () => void;
  onApplied: () => void;
}) {
  const { pushToast } = useToast();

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
        title: `Moved ${formatMoney(applied.amountUsd)}`,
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
            <Segmented
              label="Move between"
              value={level}
              onChange={(next) => {
                const options = next === 'bu' ? buOptions : teamOptions;
                setLevel(next);
                setFromScopeId(options[0]?.id ?? '');
                setToScopeId(options[1]?.id ?? '');
                setPreview(null);
              }}
              options={[
                { id: 'bu', label: 'Business units' },
                { id: 'team', label: 'Teams' },
              ]}
            />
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
                  {opt.label} ({formatMoney(opt.limitUsd)})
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
                  {opt.label} ({formatMoney(opt.limitUsd)})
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
              Preview ({formatMoney(preview.amountUsd)} moved)
            </p>
            <dl className="space-y-1.5 font-mono-tabular">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="font-sans text-mid">{preview.from.scopeName}</dt>
                <dd className="text-ink">
                  {formatMoney(preview.from.previousMonthlyUsdLimit)} →{' '}
                  <strong>{formatMoney(preview.from.newMonthlyUsdLimit)}</strong>
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="font-sans text-mid">{preview.to.scopeName}</dt>
                <dd className="text-ink">
                  {formatMoney(preview.to.previousMonthlyUsdLimit)} →{' '}
                  <strong className="text-positive">
                    {formatMoney(preview.to.newMonthlyUsdLimit)}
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
