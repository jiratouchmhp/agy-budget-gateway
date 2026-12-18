import { useEffect, useMemo, useState } from 'react';
import {
  getRoleCapabilities,
  type BudgetStatus,
  type ScopeType,
  type TopUpScopeType,
  type UserRole,
} from '@agy/shared';
import { DollarSign, Flame, Layers, Lock, PlusCircle, ShieldCheck, Zap } from 'lucide-react';
import { applyEmergencyTopUp, createTopUp, getPortalMe } from '../api/client';
import { cn } from '../utils/cn';
import { formatCurrency, formatScopeLabel, formatSpendPrecise } from '../utils/format';
import { PropertyGridRow } from './preline/PrelinePrimitives';
import { SlideOverDrawer } from './SlideOverDrawer';
import { BudgetStatusTag, StatusTag } from './StatusTag';
import { useToast } from './ToastProvider';

export interface TopUpScopeOption {
  scopeType: TopUpScopeType;
  scopeId: string;
  scopeName: string;
  monthlySpendUsd?: number;
  effectiveLimitUsd?: number;
  monthlyUncapped?: boolean;
  activeTopupUsd?: number;
  status?: BudgetStatus;
}

export interface TopUpDrawerTarget {
  mode: 'emergency' | 'request';
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  targetUserRole?: UserRole;
  requesterUserId?: string;
  availableScopes?: TopUpScopeOption[];
  monthlySpendUsd?: number;
  effectiveLimitUsd?: number;
  monthlyUncapped?: boolean;
  activeTopupUsd?: number;
  status?: BudgetStatus;
}

interface TopUpDrawerProps {
  target: TopUpDrawerTarget | null;
  userRole?: UserRole | null;
  currentUserId?: string | null;
  currentBuId?: string | null;
  onClose: () => void;
  onCompleted: () => void;
}

const DEFAULT_AMOUNT_BY_SCOPE: Record<TopUpScopeType, string> = {
  user: '100',
  team: '500',
  bu: '1500',
};

const QUICK_AMOUNT_PRESETS = ['50', '100', '250', '500'] as const;

const SCOPE_SELECTOR_META: Record<TopUpScopeType, { label: string; hint: string }> = {
  user: { label: 'My personal budget', hint: 'Personal monthly quota' },
  team: { label: 'My team budget', hint: 'Shared team pool' },
  bu: { label: 'My BU budget', hint: 'Business unit envelope' },
};

export function TopUpDrawer({
  target,
  userRole = null,
  currentUserId = null,
  currentBuId = null,
  onClose,
  onCompleted,
}: TopUpDrawerProps) {
  const { pushToast } = useToast();
  const roleCaps = userRole ? getRoleCapabilities(userRole) : null;
  const isFinopsViewer = userRole === 'finops_viewer';
  const isBuAdmin = userRole === 'bu_admin';

  const sodBlockReason = useMemo<string | null>(() => {
    if (!target) return null;
    if (isFinopsViewer) {
      return 'FinOps Viewers have read-only access and cannot submit or apply top-ups.';
    }
    if (target.mode === 'emergency') {
      if (roleCaps && !roleCaps.canIssueEmergencyTopUp) {
        return 'Your role cannot apply emergency overrides. Submit a top-up request for approval instead.';
      }
      if (isBuAdmin) {
        if (target.scopeType === 'org' || target.scopeType === 'bu') {
          return currentBuId && target.scopeType === 'bu' && target.scopeId === currentBuId
            ? 'Segregation of duties: BU Admins cannot issue emergency top-ups to their own Business Unit.'
            : 'Segregation of duties: BU Admins cannot issue emergency top-ups to Org or Business Unit scopes.';
        }
        if (
          target.scopeType === 'user' &&
          ((currentUserId && target.scopeId === currentUserId) ||
            target.targetUserRole === 'org_admin')
        ) {
          return 'Segregation of duties: BU Admins cannot issue emergency top-ups to themselves or Org Admins.';
        }
      }
    }
    return null;
  }, [target, isFinopsViewer, isBuAdmin, roleCaps, currentUserId, currentBuId]);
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
              monthlySpendUsd: me.user.monthlySpendUsd,
              effectiveLimitUsd: me.user.effectiveLimitUsd,
              monthlyUncapped: me.user.monthlyUncapped || me.user.policy.monthlyUncapped,
              activeTopupUsd: me.user.activeTopupUsd,
              status: me.user.effectiveStatus ?? me.user.status,
            },
            {
              scopeType: 'team',
              scopeId: me.team.teamId,
              scopeName: me.team.name,
              monthlySpendUsd: me.team.monthlySpendUsd,
              effectiveLimitUsd: me.team.effectiveLimitUsd,
              monthlyUncapped: me.team.monthlyUncapped,
              status: me.team.status,
            },
            {
              scopeType: 'bu',
              scopeId: me.bu.buId,
              scopeName: me.bu.name,
              monthlySpendUsd: me.bu.monthlySpendUsd,
              effectiveLimitUsd: me.bu.effectiveLimitUsd,
              monthlyUncapped: me.bu.monthlyUncapped,
              status: me.bu.status,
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
        monthlySpendUsd: target.monthlySpendUsd,
        effectiveLimitUsd: target.effectiveLimitUsd,
        monthlyUncapped: target.monthlyUncapped,
        activeTopupUsd: target.activeTopupUsd,
        status: target.status,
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
      monthlySpendUsd: target.monthlySpendUsd,
      effectiveLimitUsd: target.effectiveLimitUsd,
      monthlyUncapped: target.monthlyUncapped,
      activeTopupUsd: target.activeTopupUsd,
      status: target.status,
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

  const activeMonthlySpendUsd =
    target?.mode === 'request' && activeRequestOption?.monthlySpendUsd !== undefined
      ? activeRequestOption.monthlySpendUsd
      : target?.monthlySpendUsd;
  const activeEffectiveLimitUsd =
    target?.mode === 'request' && activeRequestOption?.effectiveLimitUsd !== undefined
      ? activeRequestOption.effectiveLimitUsd
      : target?.effectiveLimitUsd;
  const activeMonthlyUncapped =
    target?.mode === 'request' && activeRequestOption?.monthlyUncapped !== undefined
      ? activeRequestOption.monthlyUncapped
      : target?.monthlyUncapped;
  const activeTopupUsd =
    target?.mode === 'request' && activeRequestOption?.activeTopupUsd !== undefined
      ? activeRequestOption.activeTopupUsd
      : target?.activeTopupUsd;
  const activeStatus =
    target?.mode === 'request' && activeRequestOption?.status !== undefined
      ? activeRequestOption.status
      : target?.status;

  const parsedAmountPreview = Number(amountUsd);
  const safeAmountPreview =
    Number.isFinite(parsedAmountPreview) && parsedAmountPreview > 0 ? parsedAmountPreview : 0;

  function handleSelectScope(nextType: TopUpScopeType) {
    setSelectedScopeType(nextType);
    if (!amountTouched) {
      setAmountUsd(DEFAULT_AMOUNT_BY_SCOPE[nextType]);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    if (sodBlockReason) {
      setError(sodBlockReason);
      return;
    }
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
          {!isFinopsViewer ? (
            <button
              type="submit"
              form="topup-drawer-form"
              id="topup-drawer-submit"
              data-testid="topup-drawer-submit"
              className="ledger-btn-primary"
              disabled={saving || Boolean(sodBlockReason)}
            >
              {target?.mode === 'emergency' ? (
                <Zap className="size-3.5" strokeWidth={2} />
              ) : (
                <PlusCircle className="size-3.5" strokeWidth={1.75} />
              )}
              {saving
                ? 'Applying…'
                : target?.mode === 'emergency'
                  ? 'Apply Emergency Top-Up Now'
                  : 'Submit Approval Request'}
            </button>
          ) : null}
        </>
      }
    >
      {target ? (
        <form id="topup-drawer-form" onSubmit={handleSubmit} className="space-y-5">
          {/* Preline CRM Notion-Style PropertyGridRow Summary Header */}
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-1.5">
            <PropertyGridRow icon={<Layers className="size-3.5" />} label="Scope">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid uppercase">
                  {formatScopeLabel(effectiveScopeType)}
                </span>
                <span className="truncate font-medium text-ink">{effectiveScopeName}</span>
                <code className="font-mono-tabular text-[11px] text-muted">{effectiveScopeId}</code>
              </div>
            </PropertyGridRow>
            <PropertyGridRow icon={<Flame className="size-3.5" />} label="Current Burn">
              {activeMonthlySpendUsd !== undefined ? (
                <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                  <span className="font-semibold text-ink">
                    {formatSpendPrecise(activeMonthlySpendUsd)}
                  </span>
                  <span className="text-[11.5px] text-muted">MTD</span>
                  {activeTopupUsd !== undefined && activeTopupUsd > 0 ? (
                    <span className="rounded-full border border-status-healthy-border bg-positive-soft px-2 py-0.5 text-[10.5px] font-medium text-positive">
                      +{formatCurrency(activeTopupUsd, 0)} active
                    </span>
                  ) : null}
                </div>
              ) : (
                <span className="text-xs text-muted">Tracked live in gateway</span>
              )}
            </PropertyGridRow>
            <PropertyGridRow icon={<DollarSign className="size-3.5" />} label="Monthly Cap">
              <div className="flex flex-wrap items-center gap-1.5 font-mono-tabular">
                {activeMonthlyUncapped ? (
                  <span className="font-medium text-mid">Uncapped</span>
                ) : activeEffectiveLimitUsd !== undefined ? (
                  <>
                    <span className="text-muted">{formatCurrency(activeEffectiveLimitUsd, 0)}</span>
                    <span className="text-muted">→</span>
                    <span className="font-semibold text-plot">
                      {formatCurrency(activeEffectiveLimitUsd + safeAmountPreview, 0)}
                    </span>
                  </>
                ) : (
                  <span className="font-semibold text-plot">
                    +{formatCurrency(safeAmountPreview, 2)} ({durationDays}d)
                  </span>
                )}
              </div>
            </PropertyGridRow>
            <PropertyGridRow
              icon={<ShieldCheck className="size-3.5" />}
              label="Guardrail Status"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {activeStatus ? <BudgetStatusTag status={activeStatus} /> : null}
                <StatusTag
                  label={target.mode === 'emergency' ? 'Immediate Override' : 'Manager Approval'}
                  tone={target.mode === 'emergency' ? 'alert' : 'cobalt'}
                />
              </div>
            </PropertyGridRow>
          </div>

          {sodBlockReason ? (
            <div
              role="alert"
              data-testid="topup-drawer-sod-block"
              className="flex items-start gap-2 rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-3.5 py-2.5 text-xs text-status-alert"
            >
              <Lock className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.8} />
              <span>{sodBlockReason}</span>
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          <div className="rounded-xl border border-line bg-card p-3.5 text-xs leading-relaxed text-mid">
            {target.mode === 'emergency' ? (
              <p>
                <strong className="font-semibold text-ink">Immediate Override:</strong> Bypasses the
                manager queue, writes{' '}
                <code className="font-mono-tabular text-ink">temp_topup_usd</code> directly to the
                policy store + Redis, and unblocks HTTP 429 hard stops on the next request.
              </p>
            ) : (
              <p>
                <strong className="font-semibold text-ink">Manager Approval Workflow:</strong>{' '}
                Creates a pending ticket in the Top-Up Approvals queue. Once approved, temporary
                headroom activates immediately and auto-expires at the end of the selected duration.
              </p>
            )}
          </div>

          {/* Scope Selector for Request Mode (BUD-04 / EUX-06) */}
          {target.mode === 'request' && scopeOptions.length > 0 ? (
            <section className="space-y-2 border-t border-line pt-4" data-testid="topup-scope-selector">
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
                        'rounded-xl border px-3 py-2.5 text-left transition-colors',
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
            </section>
          ) : null}

          <section className="space-y-4 border-t border-line pt-4">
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
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {QUICK_AMOUNT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        setAmountUsd(preset);
                        setAmountTouched(true);
                      }}
                      className={cn(
                        'rounded-md border px-2 py-0.5 font-mono-tabular text-[11px] font-medium transition-colors',
                        amountUsd === preset
                          ? 'border-plot bg-accent-subtle text-plot'
                          : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                      )}
                    >
                      +${preset}
                    </button>
                  ))}
                </div>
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
                <p className="ledger-hint">Automatically rolls off when the window expires.</p>
              </div>
            </div>

            <div>
              <label htmlFor="topup-reason" className="mb-1.5 block text-xs font-medium text-mid">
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
          </section>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
