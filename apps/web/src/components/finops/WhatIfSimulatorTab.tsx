import { useEffect, useMemo, useState } from 'react';
import {
  simulateWhatIfScenario,
  type DisplayCurrency,
  type HierarchyTreeResponse,
  type ScopeType,
  type WhatIfBaseline,
} from '@agy/shared';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Eye,
  RotateCcw,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-react';
import { bulkApplyBudget, type BulkApplyCapResponse } from '../../api/client';
import {
  formatCurrency,
  formatDisplayCurrency,
  formatPercent,
  formatUsdSubtitle,
  pluralize,
} from '../../utils/format';
import { WhatIfImpactChart } from '../charts/FinOpsCharts';
import { useToast } from '../ToastProvider';

interface WhatIfSimulatorTabProps {
  baseline: WhatIfBaseline;
  scopeName: string;
  scopeType?: ScopeType;
  scopeId?: string;
  tree?: HierarchyTreeResponse | null;
  canEditPolicy?: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onApplyInBudgets: () => void;
  onPolicyApplied?: () => void;
}

export function WhatIfSimulatorTab({
  baseline,
  scopeName,
  scopeType = 'org',
  scopeId = '',
  tree = null,
  canEditPolicy = true,
  displayCurrency,
  exchangeRateToUsd,
  onApplyInBudgets,
  onPolicyApplied,
}: WhatIfSimulatorTabProps) {
  const { pushToast } = useToast();
  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });
  const defaultTarget =
    baseline.targetEconomyModels.find((m) => m.modelId === 'gemini-4-hydrogen')?.modelId ??
    baseline.targetEconomyModels[0]?.modelId ??
    'gemini-4-hydrogen';

  const [frontierShiftPct, setFrontierShiftPct] = useState(30);
  const [targetEconomyModelId, setTargetEconomyModelId] = useState(defaultTarget);
  const [targetCacheHitPct, setTargetCacheHitPct] = useState(
    Math.min(85, Math.max(Math.round(baseline.currentCacheHitRatePct), 70)),
  );
  const [thinkingReductionPct, setThinkingReductionPct] = useState(20);
  const [enableUserCap, setEnableUserCap] = useState(false);
  const [simulatedUserMonthlyCapUsd, setSimulatedUserMonthlyCapUsd] = useState(150);

  // Preview & Apply Simulated Policy modal state
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyTargetKind, setApplyTargetKind] = useState<'bu' | 'team' | 'user'>('bu');
  const [applyTargetId, setApplyTargetId] = useState('');
  const [applyMonthlyCapUsd, setApplyMonthlyCapUsd] = useState('150');
  const [applyDowngradePct, setApplyDowngradePct] = useState('90');
  const [applyPreview, setApplyPreview] = useState<BulkApplyCapResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [applySubmitting, setApplySubmitting] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const buOptions = useMemo(() => {
    const org = tree?.organizations?.[0];
    return (org?.businessUnits ?? []).filter((b) => b.active);
  }, [tree]);

  const teamOptions = useMemo(
    () =>
      buOptions.flatMap((bu) =>
        bu.teams
          .filter((t) => t.active)
          .map((t) => ({ teamId: t.teamId, name: t.name, buName: bu.name })),
      ),
    [buOptions],
  );

  useEffect(() => {
    if (!applyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !applySubmitting && !previewLoading) {
        setApplyOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [applyOpen, applySubmitting, previewLoading]);

  function openApplyModal() {
    setApplyError(null);
    setApplyPreview(null);
    const suggestedCap = enableUserCap
      ? simulatedUserMonthlyCapUsd
      : Math.max(
          25,
          Math.round(
            (baseline.activeUsersCount > 0
              ? result.simulatedMonthlyUsd / baseline.activeUsersCount
              : simulatedUserMonthlyCapUsd) / 5,
          ) * 5 || 150,
        );
    setApplyMonthlyCapUsd(String(suggestedCap));
    setApplyDowngradePct(frontierShiftPct >= 40 ? '80' : '90');

    if (scopeType === 'user' && scopeId) {
      setApplyTargetKind('user');
      setApplyTargetId(scopeId);
    } else if (scopeType === 'team' && scopeId) {
      setApplyTargetKind('team');
      setApplyTargetId(scopeId);
    } else if (scopeType === 'bu' && scopeId) {
      setApplyTargetKind('bu');
      setApplyTargetId(scopeId);
    } else if (buOptions.length > 0) {
      setApplyTargetKind('bu');
      setApplyTargetId(buOptions[0].buId);
    } else if (teamOptions.length > 0) {
      setApplyTargetKind('team');
      setApplyTargetId(teamOptions[0].teamId);
    } else {
      setApplyTargetKind('bu');
      setApplyTargetId('');
    }
    setApplyOpen(true);
  }

  function buildBulkPayload(dryRun: boolean) {
    const monthlyUsdLimit = Number(applyMonthlyCapUsd);
    const downgradePct = Math.max(50, Math.min(100, Math.round(Number(applyDowngradePct) || 90)));
    if (!Number.isFinite(monthlyUsdLimit) || monthlyUsdLimit < 0) {
      throw new Error('Monthly per-user USD cap must be a non-negative number.');
    }
    if (!applyTargetId.trim()) {
      throw new Error('Select a target Business Unit or Team to apply this policy.');
    }
    return {
      ...(applyTargetKind === 'bu'
        ? { buId: applyTargetId }
        : applyTargetKind === 'team'
          ? { teamId: applyTargetId }
          : { userIds: [applyTargetId] }),
      monthlyUsdLimit,
      dailyCapMode: 'keep' as const,
      downgradePct,
      hardStopPct: 100,
      dryRun,
    };
  }

  async function handleRunApplyPreview() {
    setApplyError(null);
    setPreviewLoading(true);
    try {
      const payload = buildBulkPayload(true);
      const preview = await bulkApplyBudget(payload);
      setApplyPreview(preview);
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Unable to preview policy impact');
      setApplyPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleConfirmApplyPolicy() {
    setApplyError(null);
    setApplySubmitting(true);
    try {
      const payload = buildBulkPayload(false);
      const res = await bulkApplyBudget(payload);
      const count = res.updatedCount ?? res.affectedCount ?? res.affectedUserCount ?? 0;
      pushToast({
        variant: 'success',
        title: `Simulated policy applied to ${pluralize(count, 'engineer')}`,
        description: `Monthly cap ${formatCurrency(payload.monthlyUsdLimit, 0)} (auto-downgrade at ${payload.downgradePct}%) synced live to Redis.`,
      });
      setApplyOpen(false);
      setApplyPreview(null);
      onPolicyApplied?.();
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Failed to apply simulated policy');
    } finally {
      setApplySubmitting(false);
    }
  }

  const result = useMemo(
    () =>
      simulateWhatIfScenario(baseline, {
        frontierShiftPct,
        targetEconomyModelId,
        targetCacheHitPct,
        thinkingReductionPct,
        simulatedUserMonthlyCapUsd: enableUserCap ? simulatedUserMonthlyCapUsd : null,
      }),
    [
      baseline,
      frontierShiftPct,
      targetEconomyModelId,
      targetCacheHitPct,
      thinkingReductionPct,
      enableUserCap,
      simulatedUserMonthlyCapUsd,
    ],
  );

  function applyPreset(preset: 'balanced' | 'aggressive' | 'cache' | 'reset') {
    if (preset === 'reset') {
      setFrontierShiftPct(0);
      setTargetCacheHitPct(Math.round(baseline.currentCacheHitRatePct));
      setThinkingReductionPct(0);
      setEnableUserCap(false);
      return;
    }
    if (preset === 'balanced') {
      setFrontierShiftPct(35);
      setTargetCacheHitPct(Math.max(70, Math.round(baseline.currentCacheHitRatePct)));
      setThinkingReductionPct(25);
      setEnableUserCap(false);
    } else if (preset === 'aggressive') {
      setFrontierShiftPct(60);
      setTargetCacheHitPct(80);
      setThinkingReductionPct(40);
      setEnableUserCap(true);
      setSimulatedUserMonthlyCapUsd(125);
    } else {
      setFrontierShiftPct(0);
      setTargetCacheHitPct(80);
      setThinkingReductionPct(15);
      setEnableUserCap(false);
    }
  }

  return (
    <div className="space-y-5" data-testid="whatif-simulator-tab">
      {/* Header & Quick Presets */}
      <div className="ledger-surface flex flex-wrap items-center justify-between gap-3 px-6 py-4">
        <div>
          <h2 className="text-[15.5px] font-semibold text-ink">
            Policy &amp; routing cost simulator — {scopeName}
          </h2>
          <p className="mt-0.5 text-[12px] text-muted">
            Models real historical traffic ({baseline.periodDays}-day baseline extrapolated to 30-day
            run-rate). Changes here are read-only until applied in Budgets.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <button
            type="button"
            onClick={() => applyPreset('balanced')}
            className="rounded-lg border border-line bg-card px-2.5 py-1.5 font-medium text-mid hover:bg-well hover:text-ink"
          >
            Balanced
          </button>
          <button
            type="button"
            onClick={() => applyPreset('aggressive')}
            className="rounded-lg border border-line bg-card px-2.5 py-1.5 font-medium text-mid hover:bg-well hover:text-ink"
          >
            Cost control
          </button>
          <button
            type="button"
            onClick={() => applyPreset('cache')}
            className="rounded-lg border border-line bg-card px-2.5 py-1.5 font-medium text-mid hover:bg-well hover:text-ink"
          >
            Cache-first
          </button>
          <button
            type="button"
            onClick={() => applyPreset('reset')}
            className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1.5 font-medium text-muted hover:bg-well hover:text-ink"
          >
            <RotateCcw className="size-3" />
            Reset
          </button>
        </div>
      </div>

      {/* Main 2-Column Modeler */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: 4 Interactive Levers */}
        <section className="ledger-surface space-y-5 p-6 lg:col-span-5">
          <div className="flex items-center gap-2 border-b border-line pb-3">
            <SlidersHorizontal className="size-4 text-plot" strokeWidth={1.75} />
            <h3 className="text-[14.5px] font-semibold text-ink">Optimization levers</h3>
          </div>

          {/* Lever 1: Model Routing Shift */}
          <div className="space-y-2">
            <div className="flex items-baseline justify-between text-[12.5px]">
              <label htmlFor="sim-frontier-shift" className="font-medium text-ink">
                1. Shift Frontier / Pro traffic
              </label>
              <span className="font-mono-tabular font-semibold text-plot">
                {frontierShiftPct}%
              </span>
            </div>
            <input
              id="sim-frontier-shift"
              type="range"
              min={0}
              max={80}
              step={5}
              value={frontierShiftPct}
              onChange={(e) => setFrontierShiftPct(Number(e.target.value))}
              className="w-full accent-[var(--plot)]"
            />
            <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted">
              <span>Target economy model:</span>
              <select
                aria-label="Target economy model"
                value={targetEconomyModelId}
                onChange={(e) => setTargetEconomyModelId(e.target.value)}
                className="rounded-md border border-line bg-card px-2 py-1 text-[11.5px] font-medium text-ink"
              >
                {baseline.targetEconomyModels.map((m) => (
                  <option key={m.modelId} value={m.modelId}>
                    {m.displayName} ({fmtMoney(m.inputUsdPer1m)}/{fmtMoney(m.outputUsdPer1m)})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Lever 2: Prompt Cache Hit Target */}
          <div className="space-y-2 border-t border-line pt-4">
            <div className="flex items-baseline justify-between text-[12.5px]">
              <label htmlFor="sim-cache-target" className="font-medium text-ink">
                2. Prompt cache hit target
              </label>
              <span className="font-mono-tabular font-semibold text-plot">
                {targetCacheHitPct}%
              </span>
            </div>
            <input
              id="sim-cache-target"
              type="range"
              min={0}
              max={90}
              step={5}
              value={targetCacheHitPct}
              onChange={(e) => setTargetCacheHitPct(Number(e.target.value))}
              className="w-full accent-[var(--plot)]"
            />
            <p className="text-[11.5px] text-muted tabular-nums">
              Current baseline: {formatPercent(baseline.currentCacheHitRatePct)}. Savings apply only
              above current cache hit rate.
            </p>
          </div>

          {/* Lever 3: Thinking Effort Discipline */}
          <div className="space-y-2 border-t border-line pt-4">
            <div className="flex items-baseline justify-between text-[12.5px]">
              <label htmlFor="sim-thinking-cut" className="font-medium text-ink">
                3. Thinking / reasoning reduction
              </label>
              <span className="font-mono-tabular font-semibold text-plot">
                -{thinkingReductionPct}%
              </span>
            </div>
            <input
              id="sim-thinking-cut"
              type="range"
              min={0}
              max={60}
              step={5}
              value={thinkingReductionPct}
              onChange={(e) => setThinkingReductionPct(Number(e.target.value))}
              className="w-full accent-[var(--plot)]"
            />
            <p className="text-[11.5px] text-muted tabular-nums">
              Baseline reasoning run-rate: {fmtMoney(baseline.currentThinkingCostUsd)}/mo
              (via medium default effort).
            </p>
          </div>

          {/* Lever 4: Per-User Monthly Cap Sensitivity */}
          <div className="space-y-2 border-t border-line pt-4">
            <div className="flex items-center justify-between text-[12.5px]">
              <label className="flex items-center gap-2 font-medium text-ink cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableUserCap}
                  onChange={(e) => setEnableUserCap(e.target.checked)}
                  className="size-3.5 rounded accent-[var(--plot)]"
                />
                <span>4. Test per-user monthly cap</span>
              </label>
              <span
                title={
                  enableUserCap
                    ? (formatUsdSubtitle(simulatedUserMonthlyCapUsd, 0) ?? undefined)
                    : undefined
                }
                className="font-mono-tabular font-semibold text-plot"
              >
                {enableUserCap ? fmtMoney(simulatedUserMonthlyCapUsd, 0) : 'Off'}
              </span>
            </div>
            {enableUserCap ? (
              <>
                <input
                  id="sim-user-cap"
                  type="range"
                  min={25}
                  max={500}
                  step={25}
                  value={simulatedUserMonthlyCapUsd}
                  onChange={(e) => setSimulatedUserMonthlyCapUsd(Number(e.target.value))}
                  className="w-full accent-[var(--plot)]"
                />
                <p className="text-[11.5px] text-muted tabular-nums">
                  Evaluated against {baseline.activeUsersCount} active engineer monthly spend profiles.
                </p>
              </>
            ) : (
              <p className="text-[11.5px] text-muted">
                Enable to test how many developers would hit 90% downgrade or 100% hard-stop at a tighter cap.
              </p>
            )}
          </div>
        </section>

        {/* Right: Projected Financial & Engineer Impact */}
        <section className="space-y-4 lg:col-span-7">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <article className="ledger-surface p-5">
              <span className="text-[12px] font-medium text-mid">Monthly savings</span>
              <p
                data-testid="sim-monthly-savings"
                title={formatUsdSubtitle(result.monthlySavingsUsd, 0) ?? undefined}
                className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold text-positive"
              >
                {fmtMoney(result.monthlySavingsUsd, 0)}
              </p>
              <span className="text-[11.5px] text-muted tabular-nums">
                -{result.savingsPct.toFixed(1)}% vs current pace
              </span>
            </article>

            <article className="ledger-surface p-5">
              <span className="text-[12px] font-medium text-mid">Annualized impact</span>
              <p
                title={formatUsdSubtitle(result.annualizedSavingsUsd, 0) ?? undefined}
                className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold text-ink"
              >
                {fmtMoney(result.annualizedSavingsUsd, 0)}
              </p>
              <span className="text-[11.5px] text-muted">12-month projected savings</span>
            </article>

            <article className="ledger-surface p-5">
              <div className="flex items-center justify-between text-[12px] font-medium text-mid">
                <span>Engineer impact</span>
                <Users className="size-3.5 text-muted" />
              </div>
              <p className="mt-2 font-mono-tabular text-[26px] leading-8 font-bold text-ink">
                {enableUserCap ? result.capImpact.usersHittingDowngradeCount : 0}
                <span className="ml-1 text-[13px] font-normal text-muted">
                  / {result.capImpact.activeUsersCount}
                </span>
              </p>
              <span className="text-[11.5px] text-muted tabular-nums">
                {enableUserCap
                  ? `${result.capImpact.usersHittingHardStopCount} hard-stop · ${result.capImpact.impactedUserPct.toFixed(0)}% impacted`
                  : 'Zero cap friction (routing/cache only)'}
              </span>
            </article>
          </div>

          <article className="ledger-surface p-6">
            <WhatIfImpactChart
              result={result}
              displayCurrency={displayCurrency}
              exchangeRateToUsd={exchangeRateToUsd}
            />

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <p className="text-[12px] text-muted">
                Ready to enforce simulated caps and auto-downgrade thresholds across engineers?
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onApplyInBudgets}
                  className="ledger-btn-secondary text-[12px]"
                >
                  Open Budgets
                </button>
                {canEditPolicy ? (
                  <button
                    type="button"
                    id="btn-whatif-apply-policy"
                    data-testid="btn-whatif-apply-policy"
                    onClick={openApplyModal}
                    className="ledger-btn-primary text-[12.5px]"
                  >
                    Preview &amp; Apply Simulated Policy
                    <ArrowRight className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>
          </article>
        </section>
      </div>

      {/* Preview & Apply Simulated Policy Modal */}
      {applyOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="whatif-apply-modal-title"
          data-testid="whatif-apply-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
          onClick={() => !applySubmitting && !previewLoading && setApplyOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div>
                <h2
                  id="whatif-apply-modal-title"
                  className="text-[15px] font-semibold text-ink"
                >
                  Preview &amp; Apply Simulated Policy
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  Run a dry-run preview via{' '}
                  <code className="font-mono-tabular text-mid">/api/v1/budgets/bulk-apply</code>{' '}
                  before updating engineer caps.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close simulated policy modal"
                disabled={applySubmitting || previewLoading}
                onClick={() => setApplyOpen(false)}
                className="rounded-md p-1 text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
              >
                <X className="size-4" strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4 p-5">
              {applyError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2.5 text-xs text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{applyError}</span>
                </div>
              ) : null}

              {/* Target Scope Selector */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="whatif-target-kind" className="ledger-label">
                    Apply To Scope
                  </label>
                  <select
                    id="whatif-target-kind"
                    value={applyTargetKind}
                    onChange={(e) => {
                      const nextKind = e.target.value as 'bu' | 'team' | 'user';
                      setApplyTargetKind(nextKind);
                      setApplyPreview(null);
                      if (nextKind === 'bu') setApplyTargetId(buOptions[0]?.buId ?? '');
                      else if (nextKind === 'team') setApplyTargetId(teamOptions[0]?.teamId ?? '');
                      else setApplyTargetId(scopeType === 'user' ? scopeId : '');
                    }}
                    className="ledger-input text-xs"
                  >
                    <option value="bu">Business Unit</option>
                    <option value="team">Team</option>
                    {scopeType === 'user' && scopeId ? (
                      <option value="user">Current Engineer ({scopeName})</option>
                    ) : null}
                  </select>
                </div>

                <div>
                  <label htmlFor="whatif-target-id" className="ledger-label">
                    {applyTargetKind === 'bu'
                      ? 'Business Unit'
                      : applyTargetKind === 'team'
                        ? 'Team'
                        : 'Engineer'}
                  </label>
                  {applyTargetKind === 'bu' ? (
                    <select
                      id="whatif-target-id"
                      data-testid="whatif-target-id"
                      value={applyTargetId}
                      onChange={(e) => {
                        setApplyTargetId(e.target.value);
                        setApplyPreview(null);
                      }}
                      className="ledger-input text-xs"
                    >
                      <option value="">Select Business Unit…</option>
                      {buOptions.map((b) => (
                        <option key={b.buId} value={b.buId}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  ) : applyTargetKind === 'team' ? (
                    <select
                      id="whatif-target-id"
                      data-testid="whatif-target-id"
                      value={applyTargetId}
                      onChange={(e) => {
                        setApplyTargetId(e.target.value);
                        setApplyPreview(null);
                      }}
                      className="ledger-input text-xs"
                    >
                      <option value="">Select Team…</option>
                      {teamOptions.map((t) => (
                        <option key={t.teamId} value={t.teamId}>
                          {t.buName} / {t.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id="whatif-target-id"
                      type="text"
                      readOnly
                      value={scopeName}
                      className="ledger-input bg-well text-xs text-mid"
                    />
                  )}
                </div>
              </div>

              {/* Policy Parameters */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="whatif-apply-monthly-cap" className="ledger-label">
                    Per-User Monthly Cap (USD)
                  </label>
                  <input
                    id="whatif-apply-monthly-cap"
                    data-testid="whatif-apply-monthly-cap"
                    type="number"
                    min="0"
                    step="1"
                    value={applyMonthlyCapUsd}
                    onChange={(e) => {
                      setApplyMonthlyCapUsd(e.target.value);
                      setApplyPreview(null);
                    }}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="whatif-apply-downgrade-pct" className="ledger-label">
                    Auto-Downgrade Threshold (%)
                  </label>
                  <input
                    id="whatif-apply-downgrade-pct"
                    data-testid="whatif-apply-downgrade-pct"
                    type="number"
                    min="50"
                    max="100"
                    step="5"
                    value={applyDowngradePct}
                    onChange={(e) => {
                      setApplyDowngradePct(e.target.value);
                      setApplyPreview(null);
                    }}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              </div>

              <div className="rounded-lg border border-line bg-paper px-3.5 py-2.5 text-[11.5px] text-mid">
                Simulated run-rate savings:{' '}
                <strong className="font-mono-tabular text-positive">
                  {fmtMoney(result.monthlySavingsUsd, 0)}/mo
                </strong>{' '}
                (target economy model:{' '}
                <code className="font-mono-tabular text-ink">{targetEconomyModelId}</code>). Existing
                daily loop caps are preserved (<code className="font-mono-tabular">keep</code>).
              </div>

              {/* Dry-Run Preview Results */}
              {applyPreview ? (
                <div
                  data-testid="whatif-dryrun-preview"
                  className="space-y-2.5 rounded-xl border border-accent-border bg-accent-subtle/40 p-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold text-ink">
                      <CheckCircle2 className="size-3.5 text-plot" aria-hidden="true" />
                      Dry-Run Impact Preview
                    </span>
                    <span
                      data-testid="whatif-affected-count"
                      className="rounded-full border border-accent-border bg-card px-2.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-plot"
                    >
                      {pluralize(
                        applyPreview.affectedCount ?? applyPreview.affectedUserCount ?? 0,
                        'affected user',
                      )}
                    </span>
                  </div>

                  {(applyPreview.customCapsOverriddenCount ?? 0) > 0 ? (
                    <p className="rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-2.5 py-1.5 text-[11px] text-status-alert">
                      {pluralize(applyPreview.customCapsOverriddenCount ?? 0, 'user')} currently
                      have custom caps that will be updated.
                    </p>
                  ) : null}

                  {applyPreview.sampleUsers && applyPreview.sampleUsers.length > 0 ? (
                    <ul className="divide-y divide-line rounded-lg border border-line bg-card">
                      {applyPreview.sampleUsers.slice(0, 5).map((u) => (
                        <li
                          key={u.userId}
                          className="flex items-center justify-between gap-2 px-3 py-1.5 font-mono-tabular text-[11px]"
                        >
                          <span className="truncate font-sans font-medium text-ink">
                            {u.displayName}
                          </span>
                          <span className="shrink-0 text-mid">
                            {u.currentMonthlyUncapped
                              ? 'Uncapped'
                              : formatCurrency(u.currentMonthlyUsdLimit, 0)}{' '}
                            →{' '}
                            <strong className="text-ink">
                              {formatCurrency(u.nextMonthlyUsdLimit, 0)}
                            </strong>
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-[11.5px] text-mid">
                      No active engineers found in the selected scope.
                    </p>
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/60 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setApplyOpen(false)}
                disabled={applySubmitting || previewLoading}
                className="ledger-btn-secondary text-xs"
              >
                Cancel
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  id="btn-whatif-dryrun-preview"
                  data-testid="btn-whatif-dryrun-preview"
                  disabled={previewLoading || applySubmitting || !applyTargetId}
                  onClick={() => void handleRunApplyPreview()}
                  className="ledger-btn-secondary text-xs"
                >
                  <Eye className="size-3.5" aria-hidden="true" />
                  {previewLoading ? 'Previewing…' : 'Dry-Run Preview'}
                </button>
                <button
                  type="button"
                  id="btn-whatif-confirm-apply"
                  data-testid="btn-whatif-confirm-apply"
                  disabled={
                    applySubmitting ||
                    previewLoading ||
                    !applyPreview ||
                    (applyPreview.affectedCount ?? applyPreview.affectedUserCount ?? 0) === 0
                  }
                  onClick={() => void handleConfirmApplyPolicy()}
                  className="ledger-btn-primary text-xs"
                >
                  {applySubmitting ? 'Applying…' : 'Confirm Apply Policy'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
