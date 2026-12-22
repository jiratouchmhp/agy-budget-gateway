import { useMemo, useState } from 'react';
import {
  simulateWhatIfScenario,
  type DisplayCurrency,
  type WhatIfBaseline,
} from '@agy/shared';
import { ArrowRight, RotateCcw, SlidersHorizontal, Users } from 'lucide-react';
import {
  formatDisplayCurrency,
  formatPercent,
  formatUsdSubtitle,
} from '../../utils/format';
import { WhatIfImpactChart } from '../charts/FinOpsCharts';

interface WhatIfSimulatorTabProps {
  baseline: WhatIfBaseline;
  scopeName: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onApplyInBudgets: () => void;
}

export function WhatIfSimulatorTab({
  baseline,
  scopeName,
  displayCurrency,
  exchangeRateToUsd,
  onApplyInBudgets,
}: WhatIfSimulatorTabProps) {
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
                Ready to enforce model allowlists or updated team/user caps?
              </p>
              <button
                type="button"
                onClick={onApplyInBudgets}
                className="ledger-btn-primary text-[12.5px]"
              >
                Apply policy in Budgets
                <ArrowRight className="size-3.5" />
              </button>
            </div>
          </article>
        </section>
      </div>
    </div>
  );
}
