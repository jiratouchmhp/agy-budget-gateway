import { useEffect, useMemo, useState } from 'react';
import type { FinOpsEfficiencyResponse, ModelCatalogEntry, WhatIfBaseline } from '@agy/shared';
import { BookmarkPlus, LineChart, ListChecks, RotateCcw, SlidersHorizontal, Users, X } from 'lucide-react';
import { getModels, type ListCommitmentsResponse } from '../../api/client';
import { Link, useRouter } from '../../router';
import { useSession } from '../../session';
import { formatShortDate } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Figure } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { Legend, SplitBar } from '../ui/Bars';
import { Callout } from '../ui/Callout';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { StepsChart, TrendChart, formatMoney } from '../viz';
import { ApplyPolicyDialog } from './ApplyPolicyDialog';
import { CommitmentBreakevenPanel } from './CommitmentBreakevenPanel';
import { Lever } from './Lever';
import { ScenarioCompareCard } from './ScenarioCompareCard';
import { SensitivityMatrixCard } from './SensitivityMatrixCard';
import {
  SCENARIO_SLOTS,
  buildPresetScenarios,
  defaultScenarioName,
  evaluatePlan,
  firstPlan,
  matchingPreset,
  monthShape,
  presetPlan,
  type Plan,
  type SavedScenario,
  type ScenarioSlotId,
} from './plan';

const COLORS = { shift: 'var(--viz-1)', cache: 'var(--viz-2)', reasoning: 'var(--viz-3)', cap: 'var(--viz-4)' };

export interface EvalPlannerHandoffParams {
  targetModel?: string;
  shiftPct?: string;
  evalRun?: string;
}

export interface EvalPlannerHandoffContext {
  targetModelId: string;
  targetDisplayName: string;
  shiftPct: number;
  evalRunId: string | null;
  isMidTierTarget: boolean;
}

/**
 * Augments the planner baseline so mid-tier evaluated winners (not only flash economy models)
 * can be selected and accurately priced in `simulateWhatIfScenario`, and seeds the initial plan.
 */
export function buildEvalSeededBaselineAndPlan(
  baseline: WhatIfBaseline,
  params: EvalPlannerHandoffParams,
  catalogModels: readonly ModelCatalogEntry[] = [],
): {
  effectiveBaseline: WhatIfBaseline;
  seededPlan: Plan;
  handoff: EvalPlannerHandoffContext | null;
} {
  const basePlan = firstPlan(baseline);
  const rawTarget = params.targetModel?.trim() || '';
  const rawShift = params.shiftPct?.trim() || '';
  const evalRunId = params.evalRun?.trim() || null;

  if (!rawTarget && !rawShift && !evalRunId) {
    return { effectiveBaseline: baseline, seededPlan: basePlan, handoff: null };
  }

  const parsedShift = rawShift ? Number(rawShift) : Number.NaN;
  const shiftPct = Number.isFinite(parsedShift)
    ? Math.max(0, Math.min(80, Math.round(parsedShift / 5) * 5))
    : rawTarget
      ? 50
      : basePlan.shiftPct;

  let effectiveBaseline = baseline;
  let resolvedTargetId = basePlan.targetModelId;
  let targetDisplayName =
    baseline.targetEconomyModels.find((m) => m.modelId === basePlan.targetModelId)?.displayName ??
    basePlan.targetModelId;
  let isMidTierTarget = false;

  if (rawTarget) {
    const existingEconomy = baseline.targetEconomyModels.find((m) => m.modelId === rawTarget);
    if (existingEconomy) {
      resolvedTargetId = existingEconomy.modelId;
      targetDisplayName = existingEconomy.displayName;
    } else {
      const fromBaselineModels = baseline.models.find((m) => m.modelId === rawTarget);
      const fromCatalog = catalogModels.find((m) => m.modelId === rawTarget);
      if (fromBaselineModels) {
        const added = {
          modelId: fromBaselineModels.modelId,
          displayName: fromBaselineModels.displayName,
          inputUsdPer1m: fromBaselineModels.inputUsdPer1m,
          cachedInputUsdPer1m: fromBaselineModels.cachedInputUsdPer1m,
          outputUsdPer1m: fromBaselineModels.outputUsdPer1m,
          thinkingOutputUsdPer1m:
            fromBaselineModels.thinkingOutputUsdPer1m > 0
              ? fromBaselineModels.thinkingOutputUsdPer1m
              : fromBaselineModels.outputUsdPer1m,
        };
        effectiveBaseline = {
          ...baseline,
          targetEconomyModels: [added, ...baseline.targetEconomyModels],
        };
        resolvedTargetId = added.modelId;
        targetDisplayName = added.displayName;
        isMidTierTarget = true;
      } else if (fromCatalog) {
        const added = {
          modelId: fromCatalog.modelId,
          displayName: fromCatalog.displayName,
          inputUsdPer1m: fromCatalog.inputUsdPer1m,
          cachedInputUsdPer1m: fromCatalog.cachedInputUsdPer1m,
          outputUsdPer1m: fromCatalog.outputUsdPer1m,
          thinkingOutputUsdPer1m:
            fromCatalog.thinkingOutputUsdPer1m > 0
              ? fromCatalog.thinkingOutputUsdPer1m
              : fromCatalog.outputUsdPer1m,
        };
        effectiveBaseline = {
          ...baseline,
          targetEconomyModels: [added, ...baseline.targetEconomyModels],
        };
        resolvedTargetId = added.modelId;
        targetDisplayName = added.displayName;
        isMidTierTarget = fromCatalog.tier !== 'flash' && fromCatalog.tier !== 'flash_lite';
      } else {
        // Preserve target selection even before catalog finishes loading.
        const fallbackRate = baseline.targetEconomyModels[0];
        const added = {
          modelId: rawTarget,
          displayName: rawTarget,
          inputUsdPer1m: fallbackRate?.inputUsdPer1m ?? 0.3,
          cachedInputUsdPer1m: fallbackRate?.cachedInputUsdPer1m ?? 0.075,
          outputUsdPer1m: fallbackRate?.outputUsdPer1m ?? 2.5,
          thinkingOutputUsdPer1m: fallbackRate?.thinkingOutputUsdPer1m ?? 2.5,
        };
        effectiveBaseline = {
          ...baseline,
          targetEconomyModels: [added, ...baseline.targetEconomyModels],
        };
        resolvedTargetId = rawTarget;
        targetDisplayName = rawTarget;
        isMidTierTarget = true;
      }
    }
  }

  return {
    effectiveBaseline,
    seededPlan: {
      ...basePlan,
      shiftPct,
      targetModelId: resolvedTargetId,
    },
    handoff: {
      targetModelId: resolvedTargetId,
      targetDisplayName,
      shiftPct,
      evalRunId,
      isMidTierTarget,
    },
  };
}

/** Sliders on the left. Two lines on the right show the next 30 days with and without the change. */
export function SavingsPlannerView({
  efficiency,
  commitments,
  onPolicyApplied,
  initialCatalogModels,
}: {
  efficiency: FinOpsEfficiencyResponse;
  commitments?: Request<ListCommitmentsResponse>;
  onPolicyApplied: () => void;
  initialCatalogModels?: readonly ModelCatalogEntry[];
}) {
  const { route, setParams } = useRouter();
  const { role, can } = useSession();
  const canReadCommitments =
    role === null || role === 'org_admin' || role === 'bu_admin' || role === 'finops_viewer';
  const rawBaseline = efficiency.whatIfBaseline;

  const handoffParams: EvalPlannerHandoffParams = {
    targetModel: route?.params.targetModel,
    shiftPct: route?.params.shiftPct,
    evalRun: route?.params.evalRun,
  };
  const handoffKey =
    handoffParams.targetModel || handoffParams.evalRun
      ? `${handoffParams.targetModel ?? ''}|${handoffParams.shiftPct ?? ''}|${handoffParams.evalRun ?? ''}`
      : null;

  const [catalogModels, setCatalogModels] = useState<readonly ModelCatalogEntry[]>(
    initialCatalogModels ?? [],
  );
  const [dismissedHandoffKey, setDismissedHandoffKey] = useState<string | null>(null);

  const needsCatalogLookup = Boolean(
    handoffParams.targetModel &&
      !rawBaseline.targetEconomyModels.some((m) => m.modelId === handoffParams.targetModel) &&
      !rawBaseline.models.some((m) => m.modelId === handoffParams.targetModel) &&
      !catalogModels.some((m) => m.modelId === handoffParams.targetModel),
  );

  useEffect(() => {
    if (!needsCatalogLookup || initialCatalogModels) return;
    let active = true;
    getModels()
      .then((list) => {
        if (active) setCatalogModels(list);
      })
      .catch(() => {
        // Keep baseline target list on error.
      });
    return () => {
      active = false;
    };
  }, [needsCatalogLookup, initialCatalogModels]);

  const { effectiveBaseline: baseline, seededPlan, handoff } = useMemo(
    () => buildEvalSeededBaselineAndPlan(rawBaseline, handoffParams, catalogModels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      rawBaseline,
      handoffParams.targetModel,
      handoffParams.shiftPct,
      handoffParams.evalRun,
      catalogModels,
    ],
  );

  const [plan, setPlan] = useState<Plan>(() => seededPlan);
  const [appliedHandoffKey, setAppliedHandoffKey] = useState<string | null>(handoffKey);

  useEffect(() => {
    if (!handoffKey || appliedHandoffKey === handoffKey) return;
    setPlan(seededPlan);
    setAppliedHandoffKey(handoffKey);
  }, [handoffKey, appliedHandoffKey, seededPlan]);

  const [scenarios, setScenarios] = useState<SavedScenario[]>([]);
  const [applying, setApplying] = useState(false);
  const set = (change: Partial<Plan>) => setPlan((p) => ({ ...p, ...change }));

  const dismissHandoff = () => {
    if (handoffKey) setDismissedHandoffKey(handoffKey);
    setParams({
      targetModel: undefined,
      shiftPct: undefined,
      evalRun: undefined,
    });
  };

  const result = useMemo(() => evaluatePlan(baseline, plan), [baseline, plan]);
  const shape = useMemo(
    () => monthShape(efficiency.unitEconomicsDaily, getTodayDateKeyInTz(efficiency.timezone)),
    [efficiency.unitEconomicsDaily, efficiency.timezone],
  );

  const activeCommitments = useMemo(
    () =>
      (commitments?.data?.commitments ?? []).filter(
        (c) => c.status === 'active' && c.monthlyCommitmentUsd > 0,
      ),
    [commitments?.data],
  );
  const showCommitmentPanel =
    canReadCommitments && activeCommitments.length > 0 && !commitments?.error;

  function saveScenarioSlot(slot: ScenarioSlotId) {
    const slotMeta = SCENARIO_SLOTS.find((s) => s.slot === slot) ?? SCENARIO_SLOTS[0];
    setScenarios((prev) => {
      const existing = prev.find((s) => s.slot === slot);
      const next: SavedScenario = {
        slot,
        name: existing?.name || defaultScenarioName(slot, plan, baseline),
        plan: { ...plan },
        color: slotMeta.color,
      };
      const others = prev.filter((s) => s.slot !== slot);
      const order: Record<ScenarioSlotId, number> = { A: 0, B: 1, C: 2 };
      return [...others, next].sort((a, b) => order[a.slot] - order[b.slot]);
    });
  }

  function saveNextScenarioSlot() {
    const taken = new Set(scenarios.map((s) => s.slot));
    const nextSlot = SCENARIO_SLOTS.find((s) => !taken.has(s.slot))?.slot ?? 'C';
    saveScenarioSlot(nextSlot);
  }

  function renameScenarioSlot(slot: ScenarioSlotId, name: string) {
    setScenarios((prev) => prev.map((s) => (s.slot === slot ? { ...s, name } : s)));
  }

  function removeScenarioSlot(slot: ScenarioSlotId) {
    setScenarios((prev) => prev.filter((s) => s.slot !== slot));
  }

  function comparePresets() {
    setScenarios(buildPresetScenarios(baseline, plan.targetModelId, plan.capUsd));
  }

  if (baseline.currentMonthlyRunRateUsd <= 0 && baseline.models.length === 0) {
    return (
      <Grid>
        <Card label="Scenario planner">
          <EmptyArt title="No usage data to model" detail="Model cost scenarios once usage is recorded for this scope." />
        </Card>
      </Grid>
    );
  }

  const { savingsByLever: worth, capImpact } = result;
  const people = capImpact.activeUsersCount;
  const stopped = capImpact.usersHittingHardStopCount;
  const cheaper = Math.max(0, capImpact.usersHittingDowngradeCount - stopped);
  const same = Math.max(0, people - stopped - cheaper);
  const targetName = baseline.targetEconomyModels.find((m) => m.modelId === plan.targetModelId)?.displayName ?? plan.targetModelId;
  const days = shape.days.map(formatShortDate);
  const asNow = shape.share.map((s) => s * result.baselineMonthlyUsd);
  const changed = shape.share.map((s) => s * result.simulatedMonthlyUsd);
  // The four changes together can be worth more than the bill. The columns then shrink by the same factor.
  const levers = worth.modelRoutingUsd + worth.promptCacheUsd + worth.thinkingDisciplineUsd + worth.userCapUsd;
  const fit = levers > result.monthlySavingsUsd && levers > 0 ? result.monthlySavingsUsd / levers : 1;
  const suggestedCap = plan.capUsd;

  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'user' : 'users'}`;
  const nextFreeSlot = SCENARIO_SLOTS.find((s) => !scenarios.some((saved) => saved.slot === s.slot))?.slot ?? 'C';

  return (
    <div className="space-y-[18px]" data-testid="savings-planner-view">
      {handoff && handoffKey && dismissedHandoffKey !== handoffKey ? (
        <Callout
          tone="info"
          testId="savings-eval-handoff-banner"
          title="Pre-seeded from model evaluation"
          action={
            <button
              type="button"
              data-testid="btn-dismiss-planner-handoff"
              aria-label="Dismiss evaluation banner"
              onClick={dismissHandoff}
              className="grid size-7 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-card hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          }
        >
          <p className="text-small text-ink">
            Simulating a <strong className="font-semibold">{handoff.shiftPct}%</strong> traffic shift to{' '}
            <strong className="font-semibold">{handoff.targetDisplayName}</strong>
            {handoff.isMidTierTarget ? ' (evaluated mid-tier winner)' : ''}. Adjust the levers below to
            model monthly and annual savings before updating routing rules.
            {handoff.evalRunId ? (
              <>
                {' '}
                <Link
                  to={{ page: 'models', view: 'evaluations', params: { evalRun: handoff.evalRunId } }}
                  className="font-medium text-plot underline-offset-2 hover:underline"
                >
                  Back to evaluation run
                </Link>
              </>
            ) : null}
          </p>
        </Callout>
      ) : null}

      <Grid>
        <Card
          span={5}
          wide
          icon={SlidersHorizontal}
          title="Optimization levers"
          info={`Based on the last ${baseline.periodDays} days of actual usage in ${efficiency.scope.scopeName}. Combined estimates avoid double-counting overlapping levers. No changes take effect until you apply a policy.`}
        >
          <Segmented
            label="Presets"
            className="mb-4 self-start"
            value={matchingPreset(plan, baseline)}
            onChange={(id) => id && set(presetPlan(id, baseline))}
            options={[
              { id: 'balanced', label: 'Balanced' },
              { id: 'stronger', label: 'Stronger controls' },
              { id: 'cache', label: 'Cache focus' },
            ]}
          />
          <div className="divide-y divide-line">
            <Lever
              id="plan-frontier-shift"
              label="Shift premium model traffic"
              color={COLORS.shift}
              value={plan.shiftPct}
              display={`${plan.shiftPct}%`}
              min={0}
              max={80}
              step={5}
              savesUsd={worth.modelRoutingUsd}
              onChange={(shiftPct) => set({ shiftPct })}
            >
              <span className="flex items-center gap-2">
                <label htmlFor="plan-target-model">to</label>
                <select
                  id="plan-target-model"
                  value={plan.targetModelId}
                  onChange={(e) => set({ targetModelId: e.target.value })}
                  className="ledger-input !w-auto max-w-[210px] !py-1"
                >
                  {baseline.targetEconomyModels.map((m) => (
                    <option key={m.modelId} value={m.modelId}>
                      {m.displayName}
                    </option>
                  ))}
                </select>
              </span>
            </Lever>
            <Lever
              id="plan-cache-target"
              label="Target cache hit rate"
              color={COLORS.cache}
              value={plan.cachePct}
              display={`${plan.cachePct}%`}
              min={0}
              max={90}
              step={5}
              today={{ value: baseline.currentCacheHitRatePct, label: `${Math.round(baseline.currentCacheHitRatePct)}% today` }}
              savesUsd={worth.promptCacheUsd}
              onChange={(cachePct) => set({ cachePct })}
            />
            <Lever
              id="plan-thinking-cut"
              label="Reduce reasoning tokens"
              color={COLORS.reasoning}
              value={plan.reasoningPct}
              display={plan.reasoningPct === 0 ? '0%' : `−${plan.reasoningPct}%`}
              min={0}
              max={60}
              step={5}
              savesUsd={worth.thinkingDisciplineUsd}
              onChange={(reasoningPct) => set({ reasoningPct })}
            >
              {formatMoney(baseline.currentThinkingCostUsd)} / month today
            </Lever>
            <Lever
              id="plan-user-cap"
              label={
                <label className="flex min-h-10 cursor-pointer items-center gap-2 font-medium text-ink sm:min-h-0">
                  <input
                    type="checkbox"
                    checked={plan.capOn}
                    onChange={(e) => set({ capOn: e.target.checked })}
                    className="size-4 rounded accent-[var(--plot-fill)]"
                  />
                  Monthly limit per user
                </label>
              }
              color={COLORS.cap}
              value={plan.capUsd}
              display={plan.capOn ? formatMoney(plan.capUsd) : 'Off'}
              min={25}
              max={500}
              step={25}
              savesUsd={worth.userCapUsd}
              off={!plan.capOn}
              onChange={(capUsd) => set({ capUsd })}
            >
              {plan.capOn ? `Checked against ${count(baseline.activeUsersCount)}` : 'Off'}
            </Lever>
          </div>
          <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3.5">
            <button type="button" onClick={() => set(presetPlan('reset', baseline))} className="ledger-btn-secondary ledger-btn-sm">
              <RotateCcw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Reset
            </button>
            <button
              type="button"
              data-testid="btn-quick-save-scenario"
              onClick={saveNextScenarioSlot}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <BookmarkPlus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Save {nextFreeSlot}
            </button>
          </div>
        </Card>

        <Card
          span={7}
          wide
          icon={LineChart}
          tone="good"
          title="Next 30 days"
          finding={
            result.monthlySavingsUsd > 0
              ? `**${formatMoney(result.simulatedMonthlyUsd)}** vs ${formatMoney(result.baselineMonthlyUsd)} now.`
              : `**${formatMoney(result.baselineMonthlyUsd)}**, unchanged.`
          }
          info="Projects 30-day cumulative spend from the selected period's run rate, preserving weekday and weekend usage patterns."
        >
          <div className="mb-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Figure
              label="Estimated monthly savings"
              testId="sim-monthly-savings"
              value={formatMoney(result.monthlySavingsUsd)}
              note={`${result.savingsPct.toFixed(1)}% reduction`}
              tone={result.monthlySavingsUsd > 0 ? 'good' : 'plain'}
            />
            <Figure label="Estimated annual savings" value={formatMoney(result.annualizedSavingsUsd)} note="at current pace" />
            <Figure
              label="Users affected"
              value={plan.capOn ? `${(stopped + cheaper).toLocaleString('en-US')} of ${people.toLocaleString('en-US')}` : '0 users'}
              note={plan.capOn ? `${stopped.toLocaleString('en-US')} at limit` : 'No per-user limit enabled'}
              tone={plan.capOn && stopped > 0 ? 'warn' : 'plain'}
            />
          </div>
          <TrendChart
            label="Projected 30-day cumulative spend: current baseline vs. simulated"
            height={250}
            x={days}
            series={[
              { id: 'now', label: 'Current baseline', values: asNow, color: 'var(--subtle)', dashed: true },
              { id: 'plan', label: 'Simulated', values: changed, color: 'var(--viz-1)' },
            ]}
            max={result.baselineMonthlyUsd}
            header={
              <Legend
                items={[
                  { label: 'Current baseline', color: 'var(--subtle)', display: formatMoney(result.baselineMonthlyUsd) },
                  { label: 'Simulated', color: 'var(--viz-1)', display: formatMoney(result.simulatedMonthlyUsd) },
                ]}
              />
            }
            table={{ columns: ['Day', 'Current baseline', 'Simulated'], rows: days.map((d, i) => [d, formatMoney(asNow[i]), formatMoney(changed[i])]) }}
          />
          <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-4">
            {!can.canEditMemberCaps ? (
              <p className="mr-auto text-small text-muted">An administrator can apply monthly limits.</p>
            ) : !plan.capOn ? (
              <p className="mr-auto text-small text-muted">Enable per-user limit to apply.</p>
            ) : null}
            <Link to={{ page: 'budgets' }} className="ledger-btn-secondary">
              Open budgets
            </Link>
            {can.canEditMemberCaps ? (
              <button
                type="button"
                data-testid="btn-whatif-apply-policy"
                disabled={!plan.capOn}
                title={plan.capOn ? undefined : 'Enable Monthly limit per user first'}
                onClick={() => setApplying(true)}
                className="ledger-btn-primary"
              >
                Apply simulated user cap
              </button>
            ) : null}
          </div>
        </Card>

        <Card span={7} wide icon={ListChecks} title="Savings by lever">
          <StepsChart
            label="Spend bridge from baseline to simulated scenario"
            height={230}
            steps={[
              { id: 'now', label: 'Current baseline', value: result.baselineMonthlyUsd, kind: 'total', color: 'var(--viz-0)' },
              { id: 'shift', label: 'Model routing', value: -worth.modelRoutingUsd * fit, kind: 'change', color: COLORS.shift },
              { id: 'cache', label: 'Prompt cache', value: -worth.promptCacheUsd * fit, kind: 'change', color: COLORS.cache },
              { id: 'reasoning', label: 'Reasoning reduction', value: -worth.thinkingDisciplineUsd * fit, kind: 'change', color: COLORS.reasoning },
              { id: 'cap', label: 'Per-user limit', value: -worth.userCapUsd * fit, kind: 'change', color: COLORS.cap },
              { id: 'then', label: 'Simulated', value: result.simulatedMonthlyUsd, kind: 'total', color: 'var(--viz-1)' },
            ]}
          />
        </Card>

        <Card
          span={5}
          wide
          icon={Users}
          title="User limit impact"
          finding={
            plan.capOn
              ? stopped + cheaper > 0
                ? `**${count(stopped + cheaper)}** would reach ${formatMoney(plan.capUsd)}.`
                : 'No users would reach this limit.'
              : 'No per-user limit set.'
          }
        >
          <div className="flex flex-1 flex-col justify-center gap-4">
            <SplitBar
              height={34}
              label="Users"
              parts={[
                { id: 'same', label: 'Unaffected', value: plan.capOn ? same : people, color: 'var(--heat-1)', display: count(plan.capOn ? same : people) },
                { id: 'cheaper', label: 'Downgraded', value: plan.capOn ? cheaper : 0, color: 'var(--hot-fill)', display: count(cheaper) },
                { id: 'stopped', label: 'Limit reached', value: plan.capOn ? stopped : 0, color: 'var(--bad-fill)', display: count(stopped) },
              ]}
            />
            <Legend
              className="flex-col"
              items={[
                { label: 'Unaffected', color: 'var(--heat-1)', display: count(plan.capOn ? same : people) },
                ...(plan.capOn
                  ? [
                      { label: 'Downgraded', color: 'var(--hot-fill)', display: count(cheaper) },
                      { label: 'Limit reached', color: 'var(--bad-fill)', display: count(stopped) },
                    ]
                  : []),
              ]}
            />
            {plan.capOn ? null : (
              <button type="button" onClick={() => set({ capOn: true })} className="ledger-btn-secondary self-start">
                Enable per-user limit
              </button>
            )}
          </div>
        </Card>

        {/* Save & Compare up to 3 scenarios side-by-side */}
        <ScenarioCompareCard
          baseline={baseline}
          currentPlan={plan}
          days={days}
          share={shape.share}
          scenarios={scenarios}
          onSaveSlot={saveScenarioSlot}
          onRenameSlot={renameScenarioSlot}
          onLoadScenario={(savedPlan) => setPlan({ ...savedPlan })}
          onRemoveSlot={removeScenarioSlot}
          onComparePresets={comparePresets}
        />

        {/* 2D Sensitivity Matrix (Shift % x Cache Hit %) + Commitment Breakeven Mini-Panel */}
        <SensitivityMatrixCard
          baseline={baseline}
          plan={plan}
          span={showCommitmentPanel ? 7 : 12}
          onPickCombo={(shiftPct, cachePct) => set({ shiftPct, cachePct })}
        />

        {showCommitmentPanel ? (
          <CommitmentBreakevenPanel
            commitments={activeCommitments}
            baselineMonthlyUsd={result.baselineMonthlyUsd}
            simulatedMonthlyUsd={result.simulatedMonthlyUsd}
            scopeType={efficiency.scope.scopeType}
          />
        ) : null}
      </Grid>

      {applying ? (
        <ApplyPolicyDialog
          scopeType={efficiency.scope.scopeType}
          scopeId={efficiency.scope.scopeId}
          scopeName={efficiency.scope.scopeName}
          suggestedCapUsd={suggestedCap}
          suggestedCheaperPct={plan.shiftPct >= 40 ? 80 : 90}
          capSavingsUsd={worth.userCapUsd}
          targetEconomyModelName={targetName}
          onClose={() => setApplying(false)}
          onApplied={onPolicyApplied}
        />
      ) : null}
    </div>
  );
}
