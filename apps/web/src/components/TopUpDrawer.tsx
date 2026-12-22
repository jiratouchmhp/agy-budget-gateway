import { useEffect, useMemo, useState } from 'react';
import {
  getRoleCapabilities,
  type BudgetStatus,
  type ScopeType,
  type TopUpScopeType,
  type UserRole,
} from '@agy/shared';
import { applyEmergencyTopUp, createTopUp, getPortalMe } from '../api/client';
import { cn } from '../utils/cn';
import {
  formatDisplayCurrency,
  formatScopeLabel,
  formatSpendPrecise,
  pluralize,
} from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { FactList } from './ui/Page';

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
  user: { label: 'My personal budget', hint: 'Personal monthly cap' },
  team: { label: 'My team budget', hint: 'Shared team cap' },
  bu: { label: 'My unit budget', hint: 'Business unit cap' },
};

function describeBudgetStatus(status?: BudgetStatus): string | null {
  switch (status) {
    case 'blocked':
      return 'Stopped at cap';
    case 'downgraded':
      return 'On a cheaper model';
    case 'alert':
      return 'Near cap';
    default:
      return null;
  }
}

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
  const isUnitAdmin = userRole === 'bu_admin';

  const sodBlockReason = useMemo<string | null>(() => {
    if (!target) return null;
    if (isFinopsViewer) {
      return 'FinOps viewers have read-only access and cannot grant or request extra budget.';
    }
    if (target.mode === 'emergency') {
      if (roleCaps && !roleCaps.canIssueEmergencyTopUp) {
        return 'Your role cannot grant extra budget immediately. Submit a request for approval instead.';
      }
      if (isUnitAdmin) {
        if (target.scopeType === 'org' || target.scopeType === 'bu') {
          return currentBuId && target.scopeType === 'bu' && target.scopeId === currentBuId
            ? 'Unit admins cannot grant extra budget to their own business unit. Ask an organization admin instead.'
            : 'Unit admins cannot grant extra budget at the organization or business unit level.';
        }
        if (
          target.scopeType === 'user' &&
          ((currentUserId && target.scopeId === currentUserId) ||
            target.targetUserRole === 'org_admin')
        ) {
          return 'Unit admins cannot grant extra budget to themselves or to organization admins.';
        }
      }
    }
    return null;
  }, [target, isFinopsViewer, isUnitAdmin, roleCaps, currentUserId, currentBuId]);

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
          // Degrade gracefully to explicit target passed by caller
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
  const parsedDaysPreview = Math.max(1, Math.round(Number(durationDays) || 7));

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
      setError('Enter an amount greater than $0.');
      return;
    }
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 31) {
      setError('Choose a duration between 1 and 31 days.');
      return;
    }

    setSaving(true);
    try {
      const days = Math.round(parsedDays);
      if (target.mode === 'emergency') {
        await applyEmergencyTopUp({
          scopeType: target.scopeType,
          scopeId: target.scopeId,
          amountUsd: parsedAmt,
          durationDays: days,
          reason: reason.trim() || 'Extra budget granted by admin',
        });
        pushToast({
          variant: 'success',
          title: `Gave ${formatDisplayCurrency(parsedAmt, { decimals: 0 })} extra budget to ${target.scopeName}`,
          description: `Active immediately for ${pluralize(days, 'day')}. Any cap stop is lifted right away.`,
        });
      } else {
        const reqScopeType: TopUpScopeType =
          effectiveScopeType === 'org' ? 'bu' : (effectiveScopeType as TopUpScopeType);
        await createTopUp({
          requesterUserId: target.requesterUserId,
          scopeType: reqScopeType,
          scopeId: effectiveScopeId,
          requestedUsd: parsedAmt,
          durationDays: days,
          justification: reason.trim(),
        });
        pushToast({
          variant: 'success',
          title: 'Budget request sent',
          description: `Asked for ${formatDisplayCurrency(parsedAmt, { decimals: 0 })} for ${pluralize(days, 'day')}. It is waiting in the Inbox.`,
        });
      }
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save extra budget. Try again.');
    } finally {
      setSaving(false);
    }
  }

  const abnormalStatusText = describeBudgetStatus(activeStatus);

  const factItems = target
    ? [
        {
          label: formatScopeLabel(effectiveScopeType),
          value: effectiveScopeName,
        },
        ...(activeMonthlySpendUsd !== undefined
          ? [
              {
                label: 'Used this month',
                value: (
                  <>
                    {formatSpendPrecise(activeMonthlySpendUsd)}
                    {activeTopupUsd && activeTopupUsd > 0 ? (
                      <span className="ml-2 text-caption font-medium text-positive">
                        (+{formatDisplayCurrency(activeTopupUsd, { decimals: 0 })} active)
                      </span>
                    ) : null}
                  </>
                ),
              },
            ]
          : []),
        {
          label: 'Monthly cap after change',
          value: activeMonthlyUncapped
            ? 'No cap'
            : activeEffectiveLimitUsd !== undefined
              ? `${formatDisplayCurrency(activeEffectiveLimitUsd, { decimals: 0 })} → ${formatDisplayCurrency(activeEffectiveLimitUsd + safeAmountPreview, { decimals: 0 })}`
              : `+${formatDisplayCurrency(safeAmountPreview, { decimals: 0 })} for ${pluralize(parsedDaysPreview, 'day')}`,
        },
        ...(abnormalStatusText
          ? [
              {
                label: 'Current status',
                value: (
                  <span
                    className={
                      activeStatus === 'blocked'
                        ? 'text-status-blocked'
                        : activeStatus === 'downgraded'
                          ? 'text-status-downgraded'
                          : 'text-status-alert'
                    }
                  >
                    {abnormalStatusText}
                  </span>
                ),
              },
            ]
          : []),
      ]
    : [];

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={
        target?.mode === 'emergency'
          ? `Give extra budget — ${target.scopeName}`
          : `Ask for extra budget — ${effectiveScopeName}`
      }
      subtitle={
        target?.mode === 'emergency'
          ? 'Raises this cap temporarily right away.'
          : 'Sends a request for temporary budget to an approver in the Inbox.'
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
              {saving
                ? 'Saving…'
                : target?.mode === 'emergency'
                  ? `Give ${formatDisplayCurrency(safeAmountPreview, { decimals: 0 })}`
                  : `Ask for ${formatDisplayCurrency(safeAmountPreview, { decimals: 0 })}`}
            </button>
          ) : null}
        </>
      }
    >
      {target ? (
        <form id="topup-drawer-form" onSubmit={handleSubmit} className="space-y-5">
          <FactList items={factItems} className="border-y border-line" />

          {sodBlockReason ? (
            <div
              role="alert"
              data-testid="topup-drawer-sod-block"
              className="rounded-lg border border-status-alert-border bg-status-alert-bg px-3.5 py-2.5 text-small text-status-alert"
            >
              {sodBlockReason}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          {target.mode === 'request' && scopeOptions.length > 0 ? (
            <section className="space-y-2" data-testid="topup-scope-selector">
              <span className="ledger-label">Which budget</span>
              <div
                role="radiogroup"
                aria-label="Target budget"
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
                        'rounded-lg border px-3 py-2.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                        selected
                          ? 'border-plot bg-accent-subtle text-ink'
                          : 'border-line bg-card text-ink hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-small font-semibold text-ink">{meta.label}</p>
                      <p
                        title={opt.scopeName}
                        className="mt-0.5 truncate text-caption text-mid"
                      >
                        {opt.scopeName}
                      </p>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          <section className="space-y-4">
            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="topup-amount-usd" className="ledger-label">
                  Extra amount (USD)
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
                        'rounded-md border px-2 py-1 font-mono-tabular text-caption font-medium transition-colors',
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
                  Expires after
                </label>
                <select
                  id="topup-duration-days"
                  value={durationDays}
                  onChange={(e) => setDurationDays(e.target.value)}
                  className="ledger-input"
                >
                  <option value="1">1 day</option>
                  <option value="3">3 days</option>
                  <option value="7">7 days</option>
                  <option value="14">14 days</option>
                  <option value="30">30 days</option>
                </select>
                <p className="ledger-hint">The extra budget drops off automatically when it expires.</p>
              </div>
            </div>

            <div>
              <label htmlFor="topup-reason" className="ledger-label">
                Reason
              </label>
              <textarea
                id="topup-reason"
                data-testid="topup-reason-input"
                rows={3}
                required
                minLength={5}
                placeholder={
                  target.mode === 'emergency'
                    ? 'e.g. Incident fix needed before Friday release'
                    : 'e.g. Extra budget needed for the checkout migration'
                }
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="ledger-input resize-none"
              />
            </div>

            <p className="border-t border-line pt-3 text-small text-mid">
              {target.mode === 'emergency'
                ? `Adding ${formatDisplayCurrency(safeAmountPreview, { decimals: 0 })} for ${pluralize(parsedDaysPreview, 'day')} takes effect immediately and lifts any cap stop on the next request.`
                : `This sends a request for ${formatDisplayCurrency(safeAmountPreview, { decimals: 0 })} for ${pluralize(parsedDaysPreview, 'day')} to the Inbox. Once approved, it takes effect right away and expires automatically.`}
            </p>
          </section>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
