import { useEffect, useMemo, useState } from 'react';
import type { ScopeType, TopUpScopeType } from '@agy/shared';
import { PlusCircle, Zap } from 'lucide-react';
import { applyEmergencyTopUp, createTopUp, getPortalMe } from '../api/client';
import { cn } from '../utils/cn';
import { formatCurrency, formatScopeLabel } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';

export interface TopUpScopeOption {
  scopeType: TopUpScopeType;
  scopeId: string;
  scopeName: string;
}

export interface TopUpDrawerTarget {
  mode: 'emergency' | 'request';
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  requesterUserId?: string;
  availableScopes?: TopUpScopeOption[];
}

interface TopUpDrawerProps {
  target: TopUpDrawerTarget | null;
  onClose: () => void;
  onCompleted: () => void;
}

const DEFAULT_AMOUNT_BY_SCOPE: Record<TopUpScopeType, string> = {
  user: '100',
  team: '500',
  bu: '1500',
};

const SCOPE_SELECTOR_META: Record<TopUpScopeType, { label: string; hint: string }> = {
  user: { label: 'My personal budget', hint: 'Personal monthly quota' },
  team: { label: 'My team budget', hint: 'Shared team pool' },
  bu: { label: 'My BU budget', hint: 'Business unit envelope' },
};

export function TopUpDrawer({ target, onClose, onCompleted }: TopUpDrawerProps) {
  const { pushToast } = useToast();
  const [selectedScopeType, setSelectedScopeType] = useState<TopUpScopeType>('user');
  const [fetchedScopes, setFetchedScopes] = useState<TopUpScopeOption[]>([]);
  const [amountUsd, setAmountUsd] = useState('150');
  const [amountTouched, setAmountTouched] = useState(false);
  const [durationDays, setDurationDays] = useState('7');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    const initialScope: TopUpScopeType =
      target.scopeType === 'org' ? 'bu' : (target.scopeType as TopUpScopeType);
    setSelectedScopeType(initialScope);
    setAmountUsd(DEFAULT_AMOUNT_BY_SCOPE[initialScope] ?? '150');
    setAmountTouched(false);
    setDurationDays('7');
    setReason('');
    setError(null);
    setFetchedScopes([]);

    if (target.mode === 'request' && !target.availableScopes?.length) {
      let active = true;
      getPortalMe(target.requesterUserId)
        .then((me) => {
          if (!active) return;
          const opts: TopUpScopeOption[] = [
            {
              scopeType: 'user',
              scopeId: me.user.userId,
              scopeName: me.user.displayName || me.user.email,
            },
            {
              scopeType: 'team',
              scopeId: me.team.teamId,
              scopeName: me.team.name,
            },
            {
              scopeType: 'bu',
              scopeId: me.bu.buId,
              scopeName: me.bu.name,
            },
          ];
          setFetchedScopes(opts);
        })
        .catch(() => {
          // Degrade gracefully to the explicit target passed by caller
        });
      return () => {
        active = false;
      };
    }
  }, [target]);

  const scopeOptions = useMemo<TopUpScopeOption[]>(() => {
    if (!target || target.mode !== 'request') return [];
    const base = target.availableScopes?.length ? target.availableScopes : fetchedScopes;
    const byType = new Map<TopUpScopeType, TopUpScopeOption>();
    for (const opt of base) {
      byType.set(opt.scopeType, opt);
    }
    const targetScope: TopUpScopeType =
      target.scopeType === 'org' ? 'bu' : (target.scopeType as TopUpScopeType);
    if (!byType.has(targetScope)) {
      byType.set(targetScope, {
        scopeType: targetScope,
        scopeId: target.scopeId,
        scopeName: target.scopeName,
      });
    }
    const ordered: TopUpScopeOption[] = [];
    for (const kind of ['user', 'team', 'bu'] as TopUpScopeType[]) {
      const entry = byType.get(kind);
      if (entry) ordered.push(entry);
    }
    return ordered;
  }, [target, fetchedScopes]);

  const activeRequestOption = useMemo<TopUpScopeOption | null>(() => {
    if (!target || target.mode !== 'request') return null;
    const match = scopeOptions.find((o) => o.scopeType === selectedScopeType);
    if (match) return match;
    const fallbackType: TopUpScopeType =
      target.scopeType === 'org' ? 'bu' : (target.scopeType as TopUpScopeType);
    return {
      scopeType: fallbackType,
      scopeId: target.scopeId,
      scopeName: target.scopeName,
    };
  }, [target, scopeOptions, selectedScopeType]);

  const effectiveScopeType: ScopeType =
    target?.mode === 'request' && activeRequestOption
      ? activeRequestOption.scopeType
      : (target?.scopeType ?? 'user');
  const effectiveScopeId =
    target?.mode === 'request' && activeRequestOption
      ? activeRequestOption.scopeId
      : (target?.scopeId ?? '');
  const effectiveScopeName =
    target?.mode === 'request' && activeRequestOption
      ? activeRequestOption.scopeName
      : (target?.scopeName ?? '');

  function handleSelectScope(nextType: TopUpScopeType) {
    setSelectedScopeType(nextType);
    if (!amountTouched) {
      setAmountUsd(DEFAULT_AMOUNT_BY_SCOPE[nextType]);
    }
  }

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
        });
        pushToast({
          variant: 'success',
          title: `Emergency top-up applied to ${target.scopeName}`,
          description: `Added +${formatCurrency(parsedAmt, 2)} for ${Math.round(parsedDays)}d. Any HTTP 429 block is lifted immediately.`,
        });
      } else {
        const reqScopeType: TopUpScopeType =
          effectiveScopeType === 'org' ? 'bu' : (effectiveScopeType as TopUpScopeType);
        await createTopUp({
          requesterUserId: target.requesterUserId,
          scopeType: reqScopeType,
          scopeId: effectiveScopeId,
          requestedUsd: parsedAmt,
          durationDays: Math.round(parsedDays),
          justification: reason.trim(),
        });
        pushToast({
          variant: 'success',
          title: 'Top-up request submitted',
          description: `Queued +${formatCurrency(parsedAmt, 2)} ${formatScopeLabel(reqScopeType).toLowerCase()} request for manager review.`,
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
          : `Request Budget Top-Up — ${effectiveScopeName}`
      }
      subtitle={
        target
          ? target.mode === 'emergency'
            ? `Immediately credits temporary USD headroom to ${formatScopeLabel(target.scopeType)} (${target.scopeId})`
            : `Submits a manager-approval request for ${formatScopeLabel(effectiveScopeType)} (${effectiveScopeId})`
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

          {/* Scope Selector for Request Mode (BUD-04 / EUX-06) */}
          {target.mode === 'request' && scopeOptions.length > 0 ? (
            <div className="space-y-2" data-testid="topup-scope-selector">
              <span className="ledger-label">Target Budget Envelope</span>
              <div
                role="radiogroup"
                aria-label="Top-up budget scope"
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                {scopeOptions.map((opt) => {
                  const selected = selectedScopeType === opt.scopeType;
                  const meta = SCOPE_SELECTOR_META[opt.scopeType];
                  return (
                    <button
                      key={opt.scopeType}
                      type="button"
                      id={`topup-scope-${opt.scopeType}`}
                      data-testid={`topup-scope-${opt.scopeType}`}
                      role="radio"
                      aria-checked={selected}
                      onClick={() => handleSelectScope(opt.scopeType)}
                      className={cn(
                        'rounded-lg border px-3 py-2.5 text-left transition-colors',
                        selected
                          ? 'border-plot bg-accent-subtle/60 shadow-xs'
                          : 'border-line bg-card hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-xs font-semibold text-ink">{meta.label}</p>
                      <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-mid">
                        {opt.scopeName}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="topup-amount-usd" className="ledger-label">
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
                onChange={(e) => {
                  setAmountUsd(e.target.value);
                  setAmountTouched(true);
                }}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="topup-duration-days" className="ledger-label">
                Auto-Expire Duration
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
              placeholder={
                target.mode === 'emergency'
                  ? 'e.g. Incident #4821 — lifting team hard stop for hotfix sprint'
                  : 'e.g. Additional quota required for Q3 migration refactoring'
              }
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
