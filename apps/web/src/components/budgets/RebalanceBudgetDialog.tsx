import { useEffect, useMemo, useState } from 'react';
import type { BusinessUnitNode } from '@agy/shared';
import { rebalanceBudget, type RebalanceBudgetResponse } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import type { FlatTeam } from './budgetsUtils';

export interface RebalanceBudgetDialogProps {
  open: boolean;
  onClose: () => void;
  onApplied: () => void;
  units: readonly BusinessUnitNode[];
  teams: readonly FlatTeam[];
}

export function RebalanceBudgetDialog({
  open,
  onClose,
  onApplied,
  units,
  teams,
}: RebalanceBudgetDialogProps) {
  const { pushToast } = useToast();
  const [level, setLevel] = useState<'team' | 'bu'>('team');
  const [fromScopeId, setFromScopeId] = useState('');
  const [toScopeId, setToScopeId] = useState('');
  const [amountUsd, setAmountUsd] = useState('500');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<RebalanceBudgetResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cappedTeams = useMemo(
    () =>
      teams
        .filter((t) => t.active && !t.policy.monthlyUncapped && t.effectiveLimitUsd > 0)
        .map((t) => ({
          id: t.teamId,
          label: `${t.name} (${t.buName})`,
          limitUsd: t.effectiveLimitUsd,
          leftUsd: Math.max(0, t.effectiveLimitUsd - t.monthlySpendUsd),
        })),
    [teams],
  );

  const cappedUnits = useMemo(
    () =>
      units
        .filter((u) => u.active && !u.policy.monthlyUncapped && u.effectiveLimitUsd > 0)
        .map((u) => ({
          id: u.buId,
          label: u.name,
          limitUsd: u.effectiveLimitUsd,
          leftUsd: Math.max(0, u.effectiveLimitUsd - u.monthlySpendUsd),
        })),
    [units],
  );

  const options = level === 'team' ? cappedTeams : cappedUnits;

  useEffect(() => {
    if (!open) return;
    const initialLevel: 'team' | 'bu' = cappedTeams.length >= 2 ? 'team' : 'bu';
    const opts = initialLevel === 'team' ? cappedTeams : cappedUnits;
    setLevel(initialLevel);
    setFromScopeId(opts[0]?.id ?? '');
    setToScopeId(opts[1]?.id ?? '');
    setAmountUsd('500');
    setReason('');
    setPreview(null);
    setError(null);
  }, [open, cappedTeams, cappedUnits]);

  if (!open) return null;

  function switchLevel(next: 'team' | 'bu') {
    setLevel(next);
    const opts = next === 'team' ? cappedTeams : cappedUnits;
    setFromScopeId(opts[0]?.id ?? '');
    setToScopeId(opts[1]?.id ?? '');
    setPreview(null);
    setError(null);
  }

  async function handlePreview() {
    setError(null);
    const amt = Number(amountUsd);
    if (!fromScopeId || !toScopeId || fromScopeId === toScopeId) {
      setError('Choose two different scopes to move budget between.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setError('Enter an amount greater than $0.');
      return;
    }
    if (reason.trim().length < 3) {
      setError('Enter a short reason for the audit log (at least 3 characters).');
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
      setError(err instanceof Error ? err.message : 'Could not check this transfer. Try again.');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleConfirm() {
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
        title: `Moved ${formatDisplayCurrency(applied.amountUsd, { decimals: 0 })}`,
        description: `${applied.from.scopeName} → ${applied.to.scopeName}. Both monthly caps are updated.`,
      });
      onApplied();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not move budget. Try again.');
    } finally {
      setApplying(false);
    }
  }

  return (
    <Dialog
      title="Move budget between teams"
      busy={previewing || applying}
      onClose={onClose}
      testId="rebalance-budget-modal"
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
            disabled={previewing || applying || options.length < 2}
            onClick={() => void handlePreview()}
            className="ledger-btn-secondary"
          >
            {previewing ? 'Checking…' : 'Preview transfer'}
          </button>
          <button
            type="button"
            data-testid="btn-rebalance-confirm"
            disabled={!preview || applying || previewing}
            onClick={() => void handleConfirm()}
            className="ledger-btn-primary"
          >
            {applying ? 'Moving…' : 'Move budget'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-small text-mid">
          Shift unused monthly cap from one {level === 'team' ? 'team' : 'business unit'} to
          another without raising the organization total.
        </p>

        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2.5 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        {cappedTeams.length >= 2 && cappedUnits.length >= 2 ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-small font-medium text-mid">Move between</span>
            <div className="inline-flex rounded-lg border border-line bg-well p-0.5 text-caption">
              <button
                type="button"
                onClick={() => switchLevel('team')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  level === 'team' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                Teams
              </button>
              <button
                type="button"
                onClick={() => switchLevel('bu')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  level === 'bu' ? 'bg-card text-ink shadow-xs' : 'text-mid hover:text-ink',
                )}
              >
                Business units
              </button>
            </div>
          </div>
        ) : null}

        {options.length < 2 ? (
          <p className="text-small text-mid">
            At least two active capped {level === 'team' ? 'teams' : 'business units'} are needed
            to move budget between them.
          </p>
        ) : (
          <>
            <div>
              <label htmlFor="rebalance-from" className="ledger-label">
                From (has room left)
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
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label} ({formatDisplayCurrency(opt.leftUsd, { decimals: 0 })} left of{' '}
                    {formatDisplayCurrency(opt.limitUsd, { decimals: 0 })})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="rebalance-to" className="ledger-label">
                To (needs more room)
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
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label} (cap {formatDisplayCurrency(opt.limitUsd, { decimals: 0 })})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="rebalance-amount" className="ledger-label">
                Amount to move (USD)
              </label>
              <input
                id="rebalance-amount"
                data-testid="rebalance-amount"
                type="number"
                min="1"
                step="1"
                value={amountUsd}
                onChange={(e) => {
                  setAmountUsd(e.target.value);
                  setPreview(null);
                }}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="rebalance-reason" className="ledger-label">
                Reason
              </label>
              <input
                id="rebalance-reason"
                data-testid="rebalance-reason"
                type="text"
                placeholder="e.g. Q4 release work moved from platform to payments"
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  setPreview(null);
                }}
                className="ledger-input"
              />
            </div>

            {preview ? (
              <div
                data-testid="rebalance-dryrun-preview"
                className="space-y-2 border-t border-line pt-3 text-small"
              >
                <p className="font-semibold text-ink">
                  If you move {formatDisplayCurrency(preview.amountUsd, { decimals: 0 })}:
                </p>
                <div className="space-y-1 font-mono-tabular">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-sans text-mid">{preview.from.scopeName}</span>
                    <span className="text-ink">
                      {formatDisplayCurrency(preview.from.previousMonthlyUsdLimit, { decimals: 0 })}{' '}
                      →{' '}
                      <strong>
                        {formatDisplayCurrency(preview.from.newMonthlyUsdLimit, { decimals: 0 })}
                      </strong>
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-sans text-mid">{preview.to.scopeName}</span>
                    <span className="text-positive">
                      {formatDisplayCurrency(preview.to.previousMonthlyUsdLimit, { decimals: 0 })}{' '}
                      →{' '}
                      <strong>
                        {formatDisplayCurrency(preview.to.newMonthlyUsdLimit, { decimals: 0 })}
                      </strong>
                    </span>
                  </div>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
