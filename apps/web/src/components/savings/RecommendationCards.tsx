import type { ReactNode } from 'react';
import {
  describeLevelChange,
  describeLongPrompts,
  type FinOpsEfficiencyResponse,
  type FinOpsRecommendation,
  type SeriesResponse,
} from '@agy/shared';
import { ArrowRight, Brain, KeyRound, Layers, RefreshCcw, Shuffle, TriangleAlert, WalletCards, Wallet, type LucideIcon } from 'lucide-react';
import { Link } from '../../router';
import { allowedViews, canOpenPage, type AccessContext, type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { formatShortDate } from '../../utils/format';
import { formatHumanDateTime, sanitizePlainText, type SavingsPart } from '../finops/finopsFormat';
import { Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { SplitBar } from '../ui/Bars';
import { Card, Finding } from '../ui/Card';
import { Chip } from '../ui/Chip';
import type { Tone } from '../ui/tones';
import { ColumnChart, GaugeChart, TrendChart, formatCount, formatMoney, formatPercentWhole } from '../viz';

const CHART = 150;

const isRunaway = (rec: FinOpsRecommendation) => rec.id.startsWith('rec-runaway-');

/** How a recommendation looks. The server's own title and explanation stay behind the info button. */
function lookOf(rec: FinOpsRecommendation): { icon: LucideIcon; tone: Tone; title: string } {
  if (isRunaway(rec)) return { icon: TriangleAlert, tone: 'hot', title: 'Runaway sessions' };
  switch (rec.category) {
    case 'prompt_cache':
      return { icon: RefreshCcw, tone: 'good', title: 'Increase prompt caching' };
    case 'long_context':
      return { icon: Layers, tone: 'warn', title: 'Trim long-context prompts' };
    case 'thinking_tax':
      return { icon: Brain, tone: 'blue', title: 'Reduce reasoning spend' };
    case 'model_routing':
      return { icon: Shuffle, tone: 'blue', title: 'Shift to economy models' };
    case 'budget_rightsize':
      return { icon: WalletCards, tone: 'plain', title: `Underutilized budget: ${rec.scopeName}` };
    case 'chronic_topups':
      return { icon: Wallet, tone: 'warn', title: `Frequent limit requests: ${rec.scopeName}` };
    default:
      return { icon: KeyRound, tone: 'plain', title: 'Remove unused keys' };
  }
}

/** Filters out legacy static-key recommendations when static API keys are retired and unused. */
export function visibleRecommendations(
  recs: readonly FinOpsRecommendation[],
  access: AccessContext,
): FinOpsRecommendation[] {
  const showStaticKeys =
    access.allowPhase1StaticKeys === true || (access.activePhase1KeyCount ?? 0) > 0;
  return recs.filter((rec) => rec.category !== 'idle_keys' || showStaticKeys);
}

function useAction(): (rec: FinOpsRecommendation) => { label: string; to: RouteInput } {
  const { access, can } = useSession();
  const plan: RouteInput = { page: 'savings', view: 'plan' };
  const canOpenBudgetPolicies =
    canOpenPage('budgets', access) &&
    allowedViews('budgets', access).some((v) => v.id === 'policies');
  return (rec) => {
    if (isRunaway(rec)) {
      return canOpenBudgetPolicies
        ? { label: 'Configure limits', to: { page: 'budgets', view: 'policies' } }
        : { label: 'Manage budgets', to: { page: 'budgets' } };
    }
    switch (rec.category) {
      case 'long_context':
        return canOpenPage('costs', access)
          ? { label: 'Inspect long prompts', to: { page: 'costs', view: 'deep-dive' } }
          : { label: 'View models', to: { page: 'models' } };
      case 'budget_rightsize':
        return { label: 'Rebalance budget', to: { page: 'budgets' } };
      case 'chronic_topups':
        return { label: 'Adjust limit', to: { page: 'budgets' } };
      case 'idle_keys':
        return can.canManageDevicesAndKeys
          ? { label: 'Review keys', to: { page: 'access', view: 'devices' } }
          : { label: 'View users', to: { page: 'people' } };
      default:
        return { label: 'Model in planner', to: plan };
    }
  };
}

/** Spans for a row of cards, so that the last row is always full. */
export function rowSpans(n: number): Array<4 | 6 | 12> {
  if (n === 1) return [12];
  const halves = n % 3 === 0 ? 0 : n % 3 === 2 ? 2 : 4;
  return Array.from({ length: n }, (_, i) => (i >= n - halves ? 6 : 4));
}

function LongPromptChart({ series }: { series: SeriesResponse }) {
  const p = series.promptLengths;
  if (!p) return null;
  const labels = ['Under 100k', '100k+', 'Past price step'];
  const values = [...p.buckets.map((b) => b.requests), p.pastPriceStep.requests];
  return (
    <ColumnChart
      label="Requests by prompt length"
      height={CHART}
      x={labels}
      titles={[...p.buckets.map((b) => b.label), 'Prompts exceeding the long-context pricing tier (subset of 100k+)']}
      series={[{ id: 'requests', label: 'Requests', values, color: 'var(--viz-1)' }]}
      format={formatCount}
      topLabels
      track
      hideAxis
      table={{
        columns: [
          { label: 'Prompt length' },
          { label: 'Requests', align: 'right' },
        ],
        rows: labels.map((l, i) => [l, formatCount(values[i] ?? 0)]),
      }}
    />
  );
}

/** One card for each suggestion, with the numbers it comes from and one thing to do. */
export function RecommendationCards({
  efficiency,
  lengths,
  hasOverlapReduction = false,
  combinedParts = [],
}: {
  efficiency: FinOpsEfficiencyResponse;
  lengths: Request<SeriesResponse>;
  hasOverlapReduction?: boolean;
  combinedParts?: readonly SavingsPart[];
}) {
  const { access, tree } = useSession();
  const actionFor = useAction();
  const { unitEconomicsDaily: daily, thresholds, runawayBursts, modelEfficiency, timezone, kpis } = efficiency;
  const days = daily.map((d) => formatShortDate(d.date));
  const units = (tree?.organizations ?? []).flatMap((o) => o.businessUnits);
  const combinedByCategory = new Map(combinedParts.map((p) => [p.category, p.usd]));

  /** Use of the cap of a unit or team, from the tree that is already loaded. */
  function capOf(rec: FinOpsRecommendation): { usedPct: number; text: string } | null {
    const unit = units.find((u) => u.buId === rec.scopeId);
    const node = unit ?? units.flatMap((u) => u.teams).find((t) => t.teamId === rec.scopeId);
    if (!node || node.policy.monthlyUncapped || node.effectiveLimitUsd <= 0) return null;
    return {
      usedPct: (100 * node.monthlySpendUsd) / node.effectiveLimitUsd,
      text: `${formatMoney(node.monthlySpendUsd)} of ${formatMoney(node.effectiveLimitUsd)}`,
    };
  }

  function picture(rec: FinOpsRecommendation): { chart: ReactNode; note: string | null } {
    if (isRunaway(rec)) {
      const worst = runawayBursts[0];
      const top = runawayBursts.slice(0, 5).sort((a, b) => a.hourIso.localeCompare(b.hourIso));
      const peopleCount = new Set(top.map((b) => b.userId)).size;
      return {
        chart: (
          <ColumnChart
            label="Highest hourly spend bursts"
            height={CHART}
            x={top.map((b) => formatHumanDateTime(b.hourIso, timezone).split(',')[0])}
            titles={top.map((b) => `${b.displayName}, ${formatHumanDateTime(b.hourIso, timezone)}`)}
            series={[{ id: 'spend', label: 'Hourly spend', values: top.map((b) => b.spendUsd), color: 'var(--hot-fill)' }]}
            topLabels
            track
            hideAxis
            table={{
              columns: [
                { label: 'User' },
                { label: 'Hour' },
                { label: 'Spend', align: 'right' },
              ],
              rows: top.map((b) => [b.displayName, formatHumanDateTime(b.hourIso, timezone), formatMoney(b.spendUsd)]),
            }}
          />
        ),
        note: worst
          ? top.length <= 1
            ? `**${worst.displayName}** · ${worst.requestCount === 1 ? '1 large request' : `${worst.requestCount.toLocaleString('en-US')} requests`}`
            : `Peak: **${worst.displayName}** (${formatMoney(worst.spendUsd)}) · ${top.length} hrs, ${peopleCount} ${peopleCount === 1 ? 'user' : 'users'}.`
          : null,
      };
    }
    if (rec.category === 'prompt_cache' || rec.category === 'thinking_tax') {
      const cache = rec.category === 'prompt_cache';
      const values = daily.map((d) => (d.requests > 0 ? (cache ? d.cacheHitRatePct : d.thinkingCostSharePct) : null));
      return {
        chart: (
          <TrendChart
            label={cache ? 'Prompt cache hit rate by day' : 'Reasoning share of output spend by day'}
            height={CHART}
            x={days}
            series={[{ id: rec.category, label: cache ? 'Cache hit' : 'Reasoning', values, color: 'var(--viz-1)' }]}
            max={80}
            target={cache ? { value: thresholds.cacheTargetPct, label: `Target ${thresholds.cacheTargetPct}%` } : undefined}
            format={formatPercentWhole}
            table={{
              columns: [
                { label: 'Day' },
                { label: cache ? 'Cache hit' : 'Reasoning', align: 'right' },
              ],
              rows: days
                .map((d, idx) => [d, values[idx] === null ? 'No data' : formatPercentWhole(values[idx]!)])
                .filter((_, idx) => values[idx] !== null),
            }}
          />
        ),
        note:
          describeLevelChange(daily.map((d, i) => ({ date: d.date, pct: values[i] }))) ??
          (cache ? `${Math.round(kpis.cacheHitRatePct)}% cache hit rate today.` : `${formatMoney(kpis.thinkingTaxUsd)} on reasoning.`),
      };
    }
    if (rec.category === 'long_context') {
      return {
        chart: (
          <Loaded request={lengths} what="Prompt lengths" height={CHART}>
            {(series) => <LongPromptChart series={series} />}
          </Loaded>
        ),
        note: describeLongPrompts(
          lengths.data?.promptLengths?.pastPriceStep.requests ?? kpis.longContextCliffRequests,
          kpis.contextBloat100kRequests,
        ),
      };
    }
    if (rec.category === 'model_routing') {
      const model = modelEfficiency.find((m) => rec.id === `rec-model-routing-${m.modelId}`);
      if (!model) return { chart: null, note: null };
      const bar = (label: string, pct: number) => (
        <div>
          <p className="mb-1.5 flex justify-between text-small text-mid">
            {label} <strong className="font-mono-tabular font-semibold text-ink">{Math.round(pct)}%</strong>
          </p>
          <SplitBar
            height={28}
            label={label}
            parts={[
              { id: 'model', label: model.displayName, value: pct, color: 'var(--viz-1)', display: `${Math.round(pct)}%` },
              { id: 'rest', label: 'All other models', value: Math.max(0, 100 - pct), color: 'var(--heat-1)', display: `${Math.round(100 - pct)}%` },
            ]}
          />
        </div>
      );
      return {
        chart: (
          <div style={{ minHeight: CHART }} className="flex flex-col justify-center gap-4">
            {bar('Share of requests', model.requestSharePct)}
            {bar('Share of spend', model.spendSharePct)}
          </div>
        ),
        note: `**${model.displayName}** accounts for a disproportionate share of spend.`,
      };
    }
    const cap = rec.category === 'idle_keys' ? null : capOf(rec);
    return {
      chart: cap ? (
        <GaugeChart
          label={`${rec.scopeName}, limit used`}
          height={CHART}
          value={cap.usedPct}
          centre={
            <>
              <span className="text-title font-semibold">{formatPercentWhole(cap.usedPct)}</span>
              <span className="text-caption text-muted">of limit</span>
            </>
          }
        />
      ) : null,
      note: cap ? `${cap.text} used this month.` : sanitizePlainText(rec.title),
    };
  }

  const recs = visibleRecommendations(efficiency.recommendations, access);
  const spans = rowSpans(recs.length);
  // A mark on every card says nothing.
  const mixed = recs.some((r) => r.severity !== 'high');
  return recs.map((rec, i) => {
    const look = lookOf(rec);
    const action = actionFor(rec);
    const { chart, note } = picture(rec);
    const usd = rec.estimatedMonthlySavingsUsd;
    const combinedUsd = combinedByCategory.get(rec.category);
    const reduced =
      hasOverlapReduction &&
      usd !== null &&
      usd > 0 &&
      combinedUsd !== undefined &&
      usd - combinedUsd >= 1;
    const money =
      usd !== null && usd > 0
        ? reduced
          ? `**${formatMoney(usd)} / mo** alone (${formatMoney(combinedUsd)} combined)`
          : `**${formatMoney(usd)} / mo**`
        : isRunaway(rec) && runawayBursts[0]
          ? `**${formatMoney(runawayBursts[0].spendUsd)} / hr**`
          : null;
    return (
      <Card
        key={rec.id}
        testId={`savings-rec-${rec.id}`}
        span={spans[i]}
        wide={recs.length % 2 === 1 && i === recs.length - 1}
        icon={look.icon}
        tone={look.tone}
        title={look.title}
        finding={money}
        info={
          <>
            <strong className="font-semibold text-ink">{sanitizePlainText(rec.title)}.</strong> {sanitizePlainText(rec.detail)}
          </>
        }
        action={rec.severity === 'high' && mixed ? <Chip tone="warn">High</Chip> : undefined}
      >
        {chart}
        {note ? <Finding text={note} className="mt-2" /> : null}
        <div className="mt-auto pt-3">
          <Link to={action.to} className="ledger-btn-secondary ledger-btn-sm">
            {action.label}
            <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        </div>
      </Card>
    );
  });
}
