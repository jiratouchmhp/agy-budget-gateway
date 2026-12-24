import { useMemo, useState } from 'react';
import { simulateWhatIfScenario, type FinOpsEfficiencyResponse } from '@agy/shared';
import { LineChart, ListChecks, RotateCcw, SlidersHorizontal, Users } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatShortDate } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Figure } from '../finops/parts';
import { Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { StepsChart, TrendChart, formatMoney } from '../viz';
import { ApplyPolicyDialog } from './ApplyPolicyDialog';
import { Lever } from './Lever';
import { firstPlan, matchingPreset, monthShape, presetPlan, type Plan } from './plan';

const COLORS = { shift: 'var(--viz-1)', cache: 'var(--viz-2)', reasoning: 'var(--viz-3)', cap: 'var(--viz-4)' };

/** Sliders on the left. Two lines on the right show the next 30 days with and without the change. */
export function SavingsPlannerView({ efficiency, onPolicyApplied }: { efficiency: FinOpsEfficiencyResponse; onPolicyApplied: () => void }) {
  const { can } = useSession();
  const baseline = efficiency.whatIfBaseline;
  const [plan, setPlan] = useState<Plan>(() => firstPlan(baseline));
  const [applying, setApplying] = useState(false);
  const set = (change: Partial<Plan>) => setPlan((p) => ({ ...p, ...change }));

  const result = useMemo(
    () =>
      simulateWhatIfScenario(baseline, {
        frontierShiftPct: plan.shiftPct,
        targetEconomyModelId: plan.targetModelId,
        // At or below today's level nothing changes. Without this, models under the average would still count as savings.
        targetCacheHitPct: plan.cachePct > Math.round(baseline.currentCacheHitRatePct) ? plan.cachePct : 0,
        thinkingReductionPct: plan.reasoningPct,
        simulatedUserMonthlyCapUsd: plan.capOn ? plan.capUsd : null,
      }),
    [baseline, plan],
  );
  const shape = useMemo(
    () => monthShape(efficiency.unitEconomicsDaily, getTodayDateKeyInTz(efficiency.timezone)),
    [efficiency.unitEconomicsDaily, efficiency.timezone],
  );

  if (baseline.currentMonthlyRunRateUsd <= 0 && baseline.models.length === 0) {
    return (
      <Grid>
        <Card label="Try a change">
          <EmptyArt title="No use to plan with yet" detail="Once people send requests, you can see here what a change is worth before you make it." />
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

  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'person' : 'people'}`;

  return (
    <div data-testid="savings-planner-view">
      <Grid>
        <Card
          span={5}
          wide
          icon={SlidersHorizontal}
          title="What would you change?"
          info={`Based on the last ${baseline.periodDays} days of real use in ${efficiency.scope.scopeName}. Changes are combined without counting anything twice. Nothing happens until you apply a policy.`}
          action={
            <button type="button" onClick={() => set(presetPlan('reset', baseline))} className="ledger-btn-secondary ledger-btn-sm">
              <RotateCcw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Reset
            </button>
          }
        >
          <Segmented
            label="Presets"
            className="mb-5 self-start"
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
              label="Move heavy model use"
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
              label="Reuse more prompts"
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
              label="Use less reasoning"
              color={COLORS.reasoning}
              value={plan.reasoningPct}
              display={plan.reasoningPct === 0 ? '0%' : `−${plan.reasoningPct}%`}
              min={0}
              max={60}
              step={5}
              savesUsd={worth.thinkingDisciplineUsd}
              onChange={(reasoningPct) => set({ reasoningPct })}
            >
              {formatMoney(baseline.currentThinkingCostUsd)} a month today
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
                  Monthly limit per person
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
          info="Both lines add up day by day at the pace of the selected period. Weekends count as much as they did so far."
        >
          <div className="mb-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Figure
              label="Saved each month"
              testId="sim-monthly-savings"
              value={formatMoney(result.monthlySavingsUsd)}
              note={`${result.savingsPct.toFixed(1)}% less`}
              tone={result.monthlySavingsUsd > 0 ? 'good' : 'plain'}
            />
            <Figure label="Saved in 12 months" value={formatMoney(result.annualizedSavingsUsd)} note="at this pace" />
            <Figure
              label="People affected"
              value={plan.capOn ? `${(stopped + cheaper).toLocaleString('en-US')} of ${people.toLocaleString('en-US')}` : 'Nobody'}
              note={plan.capOn ? `${stopped.toLocaleString('en-US')} stopped at the limit` : 'without a limit'}
              tone={plan.capOn && stopped > 0 ? 'warn' : 'plain'}
            />
          </div>
          <TrendChart
            label="Spend added up over the next 30 days, as now and with the change"
            height={250}
            x={days}
            series={[
              { id: 'now', label: 'As now', values: asNow, color: 'var(--subtle)', dashed: true },
              { id: 'plan', label: 'With the change', values: changed, color: 'var(--viz-1)' },
            ]}
            max={result.baselineMonthlyUsd}
            header={
              <Legend
                items={[
                  { label: 'As now', color: 'var(--subtle)', display: formatMoney(result.baselineMonthlyUsd) },
                  { label: 'With the change', color: 'var(--viz-1)', display: formatMoney(result.simulatedMonthlyUsd) },
                ]}
              />
            }
            table={{ columns: ['Day', 'As now', 'With the change'], rows: days.map((d, i) => [d, formatMoney(asNow[i]), formatMoney(changed[i])]) }}
          />
          <div className="mt-auto flex flex-wrap items-center justify-end gap-2 pt-4">
            {!can.canEditMemberCaps ? (
              <p className="mr-auto text-small text-muted">An administrator can apply monthly caps.</p>
            ) : !plan.capOn ? (
              <p className="mr-auto text-small text-muted">Enable per-person cap to apply.</p>
            ) : null}
            <Link to={{ page: 'budgets' }} className="ledger-btn-secondary">
              Open Budgets
            </Link>
            {can.canEditMemberCaps ? (
              <button
                type="button"
                data-testid="btn-whatif-apply-policy"
                disabled={!plan.capOn}
                title={plan.capOn ? undefined : 'Turn on Monthly limit per person first'}
                onClick={() => setApplying(true)}
                className="ledger-btn-primary"
              >
                Apply monthly caps
              </button>
            ) : null}
          </div>
        </Card>

        <Card span={7} wide icon={ListChecks} title="Savings by change">
          <StepsChart
            label="From the bill as now to the bill with every change"
            height={230}
            steps={[
              { id: 'now', label: 'As now', value: result.baselineMonthlyUsd, kind: 'total', color: 'var(--viz-0)' },
              { id: 'shift', label: 'Cheaper models', value: -worth.modelRoutingUsd * fit, kind: 'change', color: COLORS.shift },
              { id: 'cache', label: 'Reused prompts', value: -worth.promptCacheUsd * fit, kind: 'change', color: COLORS.cache },
              { id: 'reasoning', label: 'Less reasoning', value: -worth.thinkingDisciplineUsd * fit, kind: 'change', color: COLORS.reasoning },
              { id: 'cap', label: 'Limit per person', value: -worth.userCapUsd * fit, kind: 'change', color: COLORS.cap },
              { id: 'then', label: 'With the change', value: result.simulatedMonthlyUsd, kind: 'total', color: 'var(--viz-1)' },
            ]}
          />
        </Card>

        <Card
          span={5}
          wide
          icon={Users}
          title="Who notices"
          finding={
            plan.capOn
              ? stopped + cheaper > 0
                ? `**${count(stopped + cheaper)}** would hit ${formatMoney(plan.capUsd)}.`
                : 'Nobody would hit this limit.'
              : 'No per-person limit set.'
          }
        >
          <div className="flex flex-1 flex-col justify-center gap-4">
            <SplitBar
              height={34}
              label="People"
              parts={[
                { id: 'same', label: 'No difference', value: plan.capOn ? same : people, color: 'var(--heat-1)', display: count(plan.capOn ? same : people) },
                { id: 'cheaper', label: 'Moved to a cheaper model', value: plan.capOn ? cheaper : 0, color: 'var(--hot-fill)', display: count(cheaper) },
                { id: 'stopped', label: 'Stopped at the limit', value: plan.capOn ? stopped : 0, color: 'var(--bad-fill)', display: count(stopped) },
              ]}
            />
            <Legend
              className="flex-col"
              items={[
                { label: 'No difference', color: 'var(--heat-1)', display: count(plan.capOn ? same : people) },
                ...(plan.capOn
                  ? [
                      { label: 'Moved to a cheaper model', color: 'var(--hot-fill)', display: count(cheaper) },
                      { label: 'Stopped at the limit', color: 'var(--bad-fill)', display: count(stopped) },
                    ]
                  : []),
              ]}
            />
            {plan.capOn ? null : (
              <button type="button" onClick={() => set({ capOn: true })} className="ledger-btn-secondary self-start">
                Test a limit
              </button>
            )}
          </div>
        </Card>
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
