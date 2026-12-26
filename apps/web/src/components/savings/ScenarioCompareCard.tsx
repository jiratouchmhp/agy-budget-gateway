import { useMemo } from 'react';
import type { WhatIfBaseline } from '@agy/shared';
import { BookmarkPlus, Check, Layers, Play, Sparkles, X } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Table, Th } from '../ui/Table';
import { TrendChart, formatMoney } from '../viz';
import {
  SCENARIO_SLOTS,
  evaluatePlan,
  type Plan,
  type SavedScenario,
  type ScenarioSlotId,
} from './plan';

function shortModelName(baseline: WhatIfBaseline, modelId: string): string {
  const found = baseline.targetEconomyModels.find((m) => m.modelId === modelId);
  return found?.displayName ?? modelId;
}

/**
 * Snapshot up to 3 planner configurations (A / B / C) and compare their levers, monthly
 * savings, cap impact, and 30-day cumulative spend curves side-by-side.
 */
export function ScenarioCompareCard({
  baseline,
  currentPlan,
  days,
  share,
  scenarios,
  onSaveSlot,
  onRenameSlot,
  onLoadScenario,
  onRemoveSlot,
  onComparePresets,
}: {
  baseline: WhatIfBaseline;
  currentPlan: Plan;
  days: readonly string[];
  share: readonly number[];
  scenarios: readonly SavedScenario[];
  onSaveSlot: (slot: ScenarioSlotId) => void;
  onRenameSlot: (slot: ScenarioSlotId, name: string) => void;
  onLoadScenario: (plan: Plan) => void;
  onRemoveSlot: (slot: ScenarioSlotId) => void;
  onComparePresets: () => void;
}) {
  const evaluated = useMemo(
    () =>
      scenarios.map((scenario) => ({
        scenario,
        result: evaluatePlan(baseline, scenario.plan),
      })),
    [baseline, scenarios],
  );

  const baselineRunRate = baseline.currentMonthlyRunRateUsd;
  const baselineSeries = useMemo(
    () => share.map((s) => s * baselineRunRate),
    [share, baselineRunRate],
  );

  const bestSavingsSlot = useMemo(() => {
    if (evaluated.length < 2) return null;
    let best: { slot: ScenarioSlotId; savings: number } | null = null;
    for (const item of evaluated) {
      if (item.result.monthlySavingsUsd > (best?.savings ?? 0)) {
        best = { slot: item.scenario.slot, savings: item.result.monthlySavingsUsd };
      }
    }
    return best && best.savings > 0 ? best.slot : null;
  }, [evaluated]);

  const savedBySlot = useMemo(
    () => new Map(scenarios.map((s) => [s.slot, s])),
    [scenarios],
  );

  const findingText = useMemo(() => {
    if (evaluated.length === 0) {
      return 'Snapshot your current sliders as Scenario A, B, or C to compare trade-offs side-by-side.';
    }
    if (evaluated.length === 1) {
      const only = evaluated[0];
      return `**${only.scenario.name}** saves **${formatMoney(only.result.monthlySavingsUsd)} / mo** — save another slot to compare.`;
    }
    const sorted = [...evaluated].sort(
      (a, b) => b.result.monthlySavingsUsd - a.result.monthlySavingsUsd,
    );
    const top = sorted[0];
    const spread = top.result.monthlySavingsUsd - sorted[sorted.length - 1].result.monthlySavingsUsd;
    return `**${top.scenario.name}** leads at **${formatMoney(top.result.monthlySavingsUsd)} / mo** (${formatMoney(spread)} ahead of ${sorted[sorted.length - 1].scenario.name}).`;
  }, [evaluated]);

  const trendSeries = useMemo(
    () => [
      {
        id: 'baseline',
        label: 'Current baseline',
        values: baselineSeries,
        color: 'var(--subtle)',
        dashed: true,
      },
      ...evaluated.map(({ scenario, result }) => ({
        id: `scenario-${scenario.slot}`,
        label: scenario.name,
        values: share.map((s) => s * result.simulatedMonthlyUsd),
        color: scenario.color,
      })),
    ],
    [baselineSeries, evaluated, share],
  );

  const isSameAsCurrent = (plan: Plan) =>
    plan.shiftPct === currentPlan.shiftPct &&
    plan.targetModelId === currentPlan.targetModelId &&
    plan.cachePct === currentPlan.cachePct &&
    plan.reasoningPct === currentPlan.reasoningPct &&
    plan.capOn === currentPlan.capOn &&
    plan.capUsd === currentPlan.capUsd;

  return (
    <Card
      span={12}
      wide
      icon={Layers}
      tone="blue"
      title="Compare scenarios"
      finding={findingText}
      info="Save up to three combinations of levers to compare projected monthly bills, savings, and users affected over the next 30 days. Every scenario runs on the same historical baseline."
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {SCENARIO_SLOTS.map(({ slot, color }) => {
            const exists = savedBySlot.has(slot);
            return (
              <button
                key={slot}
                type="button"
                data-testid={`btn-save-scenario-${slot}`}
                onClick={() => onSaveSlot(slot)}
                className="ledger-btn-secondary ledger-btn-sm"
              >
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: color }}
                  className="size-2 shrink-0 rounded-[3px]"
                />
                {exists ? `Update ${slot}` : `Save as ${slot}`}
              </button>
            );
          })}
          {scenarios.length < 3 ? (
            <button
              type="button"
              data-testid="btn-compare-presets"
              onClick={onComparePresets}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Sparkles className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Compare 3 presets
            </button>
          ) : null}
        </div>
      }
      testId="savings-scenario-compare"
    >
      {evaluated.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-dashed border-line-strong bg-well/40 px-4 py-5">
          <div className="min-w-0 flex-1">
            <p className="text-body font-medium text-ink">No scenarios saved yet</p>
            <p className="mt-0.5 text-small text-mid">
              Adjust the sliders above and snapshot them into slots A, B, and C, or load Conservative, Balanced, and Aggressive presets in one click.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onSaveSlot('A')}
              className="ledger-btn-primary ledger-btn-sm"
            >
              <BookmarkPlus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Save current as A
            </button>
            <button
              type="button"
              onClick={onComparePresets}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Sparkles className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Compare 3 presets
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Compact side-by-side comparison table */}
          <div className="min-w-0 xl:col-span-7">
            <div className="overflow-hidden rounded-xl border border-line">
              <Table
                label="Side-by-side scenario comparison"
                bare
                minWidth={520}
                testId="scenario-compare-table"
              >
                <thead>
                  <tr>
                    <Th>Metric</Th>
                    <Th align="right">Current baseline</Th>
                    {evaluated.map(({ scenario }) => {
                      const active = isSameAsCurrent(scenario.plan);
                      return (
                        <Th key={scenario.slot} align="right">
                          <div className="inline-flex flex-col items-end gap-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                style={{ backgroundColor: scenario.color }}
                                className="size-2 shrink-0 rounded-[3px]"
                              />
                              <input
                                type="text"
                                aria-label={`Scenario ${scenario.slot} name`}
                                maxLength={24}
                                value={scenario.name}
                                onChange={(e) => onRenameSlot(scenario.slot, e.target.value)}
                                className="w-[104px] rounded border border-transparent bg-transparent px-1 py-0.5 text-right text-caption font-semibold text-ink transition-colors hover:border-line-strong focus:border-plot focus:bg-card focus:outline-none"
                              />
                              <button
                                type="button"
                                aria-label={`Remove scenario ${scenario.slot}`}
                                onClick={() => onRemoveSlot(scenario.slot)}
                                className="grid size-5 place-items-center rounded text-muted transition-colors hover:bg-bad-soft hover:text-bad"
                              >
                                <X className="size-3" strokeWidth={2} aria-hidden="true" />
                              </button>
                            </div>
                            <div className="flex items-center gap-1">
                              {bestSavingsSlot === scenario.slot ? (
                                <Chip tone="good">
                                  Top savings
                                </Chip>
                              ) : null}
                              <button
                                type="button"
                                disabled={active}
                                onClick={() => onLoadScenario(scenario.plan)}
                                className={cn(
                                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption font-medium transition-colors',
                                  active
                                    ? 'text-good'
                                    : 'text-plot hover:bg-accent-subtle',
                                )}
                              >
                                {active ? (
                                  <>
                                    <Check className="size-3" strokeWidth={2} aria-hidden="true" />
                                    Loaded
                                  </>
                                ) : (
                                  <>
                                    <Play className="size-2.5" strokeWidth={2} aria-hidden="true" />
                                    Load
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        </Th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="font-medium text-mid">Projected monthly bill</td>
                    <td className="text-right font-mono-tabular font-semibold text-ink">
                      {formatMoney(baselineRunRate)}
                    </td>
                    {evaluated.map(({ scenario, result }) => (
                      <td
                        key={scenario.slot}
                        className="text-right font-mono-tabular font-semibold text-secondary-ink"
                      >
                        {formatMoney(result.simulatedMonthlyUsd)}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="font-medium text-mid">Saved each month</td>
                    <td className="text-right font-mono-tabular text-muted">—</td>
                    {evaluated.map(({ scenario, result }) => (
                      <td key={scenario.slot} className="text-right font-mono-tabular">
                        <span
                          className={cn(
                            'font-semibold',
                            result.monthlySavingsUsd > 0 ? 'text-good' : 'text-muted',
                          )}
                        >
                          {result.monthlySavingsUsd > 0
                            ? formatMoney(result.monthlySavingsUsd)
                            : formatMoney(0)}
                        </span>
                        <span className="block text-caption text-muted">
                          {result.savingsPct.toFixed(1)}% less
                        </span>
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="font-medium text-mid">Saved in 12 months</td>
                    <td className="text-right font-mono-tabular text-muted">—</td>
                    {evaluated.map(({ scenario, result }) => (
                      <td
                        key={scenario.slot}
                        className="text-right font-mono-tabular font-medium text-ink"
                      >
                        {formatMoney(result.annualizedSavingsUsd)}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="text-mid">Premium model shift</td>
                    <td className="text-right font-mono-tabular text-muted">0%</td>
                    {evaluated.map(({ scenario }) => (
                      <td key={scenario.slot} className="text-right font-mono-tabular text-ink">
                        <span>{scenario.plan.shiftPct}%</span>
                        {scenario.plan.shiftPct > 0 ? (
                          <span className="block truncate text-caption text-muted">
                            {shortModelName(baseline, scenario.plan.targetModelId)}
                          </span>
                        ) : null}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="text-mid">Prompt cache target</td>
                    <td className="text-right font-mono-tabular text-muted">
                      {Math.round(baseline.currentCacheHitRatePct)}%
                    </td>
                    {evaluated.map(({ scenario }) => (
                      <td key={scenario.slot} className="text-right font-mono-tabular text-ink">
                        {scenario.plan.cachePct}%
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="text-mid">Reasoning reduction</td>
                    <td className="text-right font-mono-tabular text-muted">0%</td>
                    {evaluated.map(({ scenario }) => (
                      <td key={scenario.slot} className="text-right font-mono-tabular text-ink">
                        {scenario.plan.reasoningPct > 0 ? `−${scenario.plan.reasoningPct}%` : '0%'}
                      </td>
                    ))}
                  </tr>
                  <tr>
                    <td className="text-mid">Per-user limit</td>
                    <td className="text-right font-mono-tabular text-muted">Off</td>
                    {evaluated.map(({ scenario, result }) => {
                      const stopped = result.capImpact.usersHittingHardStopCount;
                      const affected = result.capImpact.usersHittingDowngradeCount;
                      return (
                        <td key={scenario.slot} className="text-right font-mono-tabular text-ink">
                          {scenario.plan.capOn ? (
                            <>
                              <span>{formatMoney(scenario.plan.capUsd)}</span>
                              <span className="block text-caption text-muted">
                                {affected > 0
                                  ? `${affected} affected (${stopped} blocked)`
                                  : '0 affected'}
                              </span>
                            </>
                          ) : (
                            <span className="text-muted">Off</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                </tbody>
              </Table>
            </div>
          </div>

          {/* Multi-line cumulative 30-day TrendChart */}
          <div className="flex min-w-0 flex-col xl:col-span-5">
            <TrendChart
              testId="scenario-compare-chart"
              label="Next 30 days cumulative spend across saved scenarios"
              height={252}
              x={days}
              series={trendSeries}
              max={baselineRunRate}
              header={
                <Legend
                  items={[
                    { label: 'Current baseline', color: 'var(--subtle)', display: formatMoney(baselineRunRate) },
                    ...evaluated.map(({ scenario, result }) => ({
                      label: scenario.name,
                      color: scenario.color,
                      display: formatMoney(result.simulatedMonthlyUsd),
                    })),
                  ]}
                />
              }
              table={{
                columns: ['Day', 'Current baseline', ...evaluated.map(({ scenario }) => scenario.name)],
                rows: days.map((day, idx) => [
                  day,
                  formatMoney(baselineSeries[idx] ?? 0),
                  ...evaluated.map(({ result }) => formatMoney((share[idx] ?? 0) * result.simulatedMonthlyUsd)),
                ]),
              }}
            />
          </div>
        </div>
      )}
    </Card>
  );
}
