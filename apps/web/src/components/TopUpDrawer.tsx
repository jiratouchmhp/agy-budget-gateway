import { useEffect, useState } from 'react';
import type { ScopeType, TopUpScopeType } from '@agy/shared';
import { PlusCircle, Zap } from 'lucide-react';
import { applyEmergencyTopUp, createTopUp } from '../api/client';
import { formatCurrency, formatScopeLabel } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';

export interface TopUpDrawerTarget {
  mode: 'emergency' | 'request';
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  requesterUserId?: string;
}

interface TopUpDrawerProps {
  target: TopUpDrawerTarget | null;
  onClose: () => void;
  onCompleted: () => void;
}

export function TopUpDrawer({ target, onClose, onCompleted }: TopUpDrawerProps) {
  const { pushToast } = useToast();
  const [amountUsd, setAmountUsd] = useState('150');
  const [durationDays, setDurationDays] = useState('7');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    setAmountUsd(target.scopeType === 'user' ? '100' : target.scopeType === 'team' ? '500' : '1500');
    setDurationDays('7');
    setReason(
      target.mode === 'emergency'
        ? 'Emergency Ops ceiling extension for active production incident / release'
        : 'Temporary quota increase required for release sprint refactoring',
    );
    setError(null);
  }, [target]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    setError(null);

    const parsedAmt = Number(amountUsd);
    const parsedDays = Number(durationDays);
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setError('Top-up amount must be greater than $0.');
      return;
    }
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 31) {
      setError('Duration must be between 1 and 31 days.');
      return;
    }

    setSaving(true);
    try {
      if (target.mode === 'emergency') {
        await applyEmergencyTopUp({
          scopeType: target.scopeType,
          scopeId: target.scopeId,
          amountUsd: parsedAmt,
          durationDays: Math.round(parsedDays),
          reason: reason.trim() || 'Emergency Ops budget top-up',
          operatorEmail: 'ops-oncall@acme-enterprise.internal',
        });
        pushToast({
          variant: 'success',
          title: `Emergency top-up applied to ${target.scopeName}`,
          description: `Added +${formatCurrency(parsedAmt, 2)} for ${Math.round(parsedDays)}d. Any HTTP 429 block is lifted immediately.`,
        });
      } else {
        const reqScopeType: TopUpScopeType =
          target.scopeType === 'org' ? 'bu' : (target.scopeType as TopUpScopeType);
        await createTopUp({
          requesterUserId: target.requesterUserId,
          scopeType: reqScopeType,
          scopeId: target.scopeId,
          requestedUsd: parsedAmt,
          durationDays: Math.round(parsedDays),
          justification: reason.trim(),
        });
        pushToast({
          variant: 'success',
          title: 'Top-up request submitted',
          description: `Queued +${formatCurrency(parsedAmt, 2)} request for manager review.`,
        });
      }
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to process top-up');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={
        target?.mode === 'emergency'
          ? `Emergency Ops Top-Up — ${target.scopeName}`
          : `Request Budget Top-Up — ${target?.scopeName ?? ''}`
      }
      subtitle={
        target
          ? target.mode === 'emergency'
            ? `Immediately credits temporary USD headroom to ${formatScopeLabel(target.scopeType)} (${target.scopeId})`
            : `Submits a manager-approval request for ${formatScopeLabel(target.scopeType)} (${target.scopeId})`
          : undefined
      }
      testId="topup-drawer"
      footer={
        <>
          <button
            type="button"
            id="topup-drawer-cancel"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="topup-drawer-form"
            id="topup-drawer-submit"
            data-testid="topup-drawer-submit"
            className="ledger-btn-primary"
            disabled={saving}
          >
            {target?.mode === 'emergency' ? (
              <Zap className="h-3.5 w-3.5" />
            ) : (
              <PlusCircle className="h-3.5 w-3.5" />
            )}
            {saving
              ? 'Applying…'
              : target?.mode === 'emergency'
                ? 'Apply Emergency Top-Up Now'
                : 'Submit Approval Request'}
          </button>
        </>
      }
    >
      {target ? (
        <form id="topup-drawer-form" onSubmit={handleSubmit} className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          <div className="rounded-lg border border-border bg-surface-subtle/70 p-3.5 text-xs text-ink-secondary">
            {target.mode === 'emergency' ? (
              <p>
                <strong>Immediate Override:</strong> Bypasses the manager queue, writes{' '}
                <code className="font-mono-tabular text-ink-primary">temp_topup_usd</code> directly
                to the policy store + Redis, and unblocks HTTP 429 hard stops on the next request.
              </p>
            ) : (
              <p>
                <strong>Manager Approval Workflow:</strong> Creates a pending ticket in the Top-Up
                Approvals queue. Once approved, temporary headroom activates immediately and
                auto-expires at the end of the selected duration.
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="topup-amount-usd"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Temporary Headroom (USD)
              </label>
              <input
                id="topup-amount-usd"
                data-testid="topup-amount-input"
                type="number"
                step="1"
                min="1"
                required
                value={amountUsd}
                onChange={(e) => setAmountUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label
                htmlFor="topup-duration-days"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Auto-Expire Duration (Days)
              </label>
              <select
                id="topup-duration-days"
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                className="ledger-input font-mono-tabular"
              >
                <option value="1">1 day (24h)</option>
                <option value="3">3 days</option>
                <option value="7">7 days</option>
                <option value="14">14 days</option>
                <option value="30">30 days (end of cycle)</option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="topup-reason"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              Audit Justification
            </label>
            <textarea
              id="topup-reason"
              data-testid="topup-reason-input"
              rows={3}
              required
              minLength={5}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="ledger-input resize-none"
            />
          </div>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
