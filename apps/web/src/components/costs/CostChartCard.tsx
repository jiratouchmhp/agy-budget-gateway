import { useMemo, useState, type ReactNode } from 'react';
import { DollarSign, Layers, Receipt, TrendingDown, TrendingUp, Users, Zap } from 'lucide-react';
import type { DailyUsagePoint, OutcomeSeries, SeriesResponse } from '@agy/shared';
import { outcomeTotals } from '@agy/shared';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { formatDisplayCurrency, formatShortDate } from '../../utils/format';
import { CapMeter, Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { NEUTRAL_COLOR, SERIES_COLORS, colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { KpiTabs, Segmented, type KpiItem } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod } from '../ui/ScopeBar';
import type { Tone } from '../ui/tones';
import {
  ColumnChart,
  PeopleDots,
  RunningTotal,
  StackedAreaChart,
  TrendChart,
  formatCount,
  formatMoney,
  formatMoneyShort,
  type PeopleBin,
  type StackedAreaSeries,
  type VizTable,
} from '../viz';
import { formatShare, formatTokenCount } from './costsUtils';
import type { SeriesState } from './hooks';
import { endsToday, groupDays, isThisMonth, nameDays, shortNameDays, type DayGroups, type Limits } from './periods';

export type CostChart = 'cost' | 'by_model' | 'total' | 'tokens' | 'savings' | 'requests' | 'per_request';

const CHARTS: ReadonlyArray<{ id: Exclude<CostChart, 'per_request'>; label: string }> = [
  { id: 'cost', label: 'Cost' },
  { id: 'by_model', label: 'By model' },
  { id: 'total', label: 'Running total' },
  { id: 'tokens', label: 'Token mix' },
  { id: 'savings', label: 'Savings' },
  { id: 'requests', label: 'Requests' },
];

export function parseCostChart(raw?: string): CostChart {
  if (raw === 'per_request') return 'per_request';
  return CHARTS.find((c) => c.id === raw)?.id ?? 'cost';
}

/** Which figure belongs to which chart, both ways. */
const FIGURE_OF: Record<CostChart, string> = {
  cost: 'spend',
  by_model: 'spend',
  total: 'spend',
  savings: 'spend',
  per_request: 'person',
  requests: 'requests',
  tokens: 'price',
};
const CHART_OF: Record<string, CostChart> = { spend: 'cost', person: 'per_request', requests: 'requests', price: 'tokens' };

const MODEL_STACK_COLORS = [
  SERIES_COLORS[0],
  SERIES_COLORS[1],
  SERIES_COLORS[2],
  SERIES_COLORS[3],
  'var(--heat-3)',
] as const;

export const TOKEN_KINDS = [
  { id: 'input', label: 'Uncached input', tokens: 'uncachedInputTokens', usd: 'inputCostUsd' },
  { id: 'cached', label: 'Cached input', tokens: 'cachedInputTokens', usd: 'cachedInputCostUsd' },
  { id: 'output', label: 'Output', tokens: 'outputTokens', usd: 'outputCostUsd' },
  { id: 'thinking', label: 'Reasoning', tokens: 'thinkingTokens', usd: 'thinkingCostUsd' },
] as const;

export const OUTCOME_KINDS: ReadonlyArray<{ id: Exclude<keyof OutcomeSeries, 'keys' | 'p50Ms' | 'p95Ms'>; label: string; color: string }> = [
  { id: 'answered', label: 'Completed', color: colorFor('kind', 'answered') },
  { id: 'cheaper', label: 'Downgraded', color: colorFor('kind', 'cheaper') },
  { id: 'stopped', label: 'Blocked (limit)', color: colorFor('kind', 'stopped') },
  { id: 'protected', label: 'Blocked by Model Armor', color: colorFor('kind', 'protected') },
  { id: 'failed', label: 'Failed', color: colorFor('kind', 'failed') },
  { id: 'other', label: 'Canceled', color: colorFor('kind', 'outcome_other') },
];

const perMillion = (usd: number, tokens: number) => (tokens > 0 ? (usd / tokens) * 1e6 : 0);
const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** "+$14,284" with a colour that follows how large the change is. */
function change(now: number, before: number, than: string, shortThan: string, unfinished: boolean): KpiItem['chip'] {
  if (before <= 0) return now > 0 ? { text: `No spend ${than}`, shortText: `No ${shortThan} spend`, tone: 'blue' } : null;
  const delta = now - before;
  const pct = (100 * delta) / before;
  if (Math.abs(pct) < 1) return { text: `Same as ${than}`, shortText: `Same vs ${shortThan}`, tone: 'plain' };
  const sign = delta > 0 ? '+' : '−';
  return {
    text: `${sign}${formatMoney(Math.abs(delta))} on ${than}`,
    shortText: `${sign}${formatMoneyShort(Math.abs(delta))} vs ${shortThan}`,
    // Half a day is always cheaper than a whole one, so that is not good news.
    tone: unfinished ? 'plain' : pct >= 50 ? 'hot' : pct >= 5 ? 'warn' : pct < 0 ? 'good' : 'plain',
    icon: delta > 0 ? TrendingUp : TrendingDown,
  };
}

interface CostChartCardProps {
  data: ExtendedTokenUsageAnalyticsResponse;
  period: SelectedPeriod;
  /** Only part of the usage is shown, so caps and outlooks do not apply. */
  filtered: boolean;
  limits: Limits;
  chart: CostChart;
  onChart: (chart: CostChart) => void;
  /** Breakdowns of all usage. Empty while they load, and while a filter is on. */
  extra: SeriesState;
  onClearFilters: () => void;
  /** Opens the canonical By person view when clicking the Per user figure. */
  onOpenPeople?: () => void;
  /** Quiet link beside the chart switcher directing to `/costs/people`. */
  peopleLink?: ReactNode;
  span?: 8 | 12;
}

/** The figures of the period, and below them the chart they switch. */
export function CostChartCard(props: CostChartCardProps) {
  const { data, period, filtered, limits, chart, onChart, extra, onOpenPeople, peopleLink, span = 12 } = props;
  const outcomes = extra.data?.outcomesByDay ?? null;
  const spread = extra.data?.peopleSpread;
  const { summary } = data;
  const days = useMemo(() => data.dailySeries ?? [], [data.dailySeries]);
  const before = useMemo(() => data.previousDailySeries ?? data.previousPeriod?.dailySeries ?? [], [data]);
  const groups = useMemo(() => groupDays(days.map((d) => d.date)), [days]);
  const onePerson = data.scope.scopeType === 'user';
  const activeChart: CostChart = !onePerson && chart === 'per_request' ? 'cost' : chart;
  const than = before.length > 0 ? nameDays(before[0].date, before[before.length - 1].date) : 'the period before';
  const shortThan = before.length > 0 ? shortNameDays(before[0].date, before[before.length - 1].date) : 'prior';

  const kpis = useMemo<KpiItem[]>(() => {
    const spentBefore = data.previousPeriod?.spendUsd ?? 0;
    const price = perMillion(summary.totalUsd, summary.totalTokens);
    const priceBefore = perMillion(total(before.map((d) => d.totalUsd)), total(before.map((d) => d.totalTokens)));
    const priceChange = priceBefore > 0 && price > 0 ? Math.round((100 * (price - priceBefore)) / priceBefore) : null;
    // Prefer filtered series median when available; fall back to usage report median.
    const median = spread?.medianUsd ?? data.adoption?.medianSpendPerActiveUserUsd;
    const answered = outcomes ? outcomeTotals(outcomes) : null;
    const answeredPct = answered && answered.all > 0 ? (100 * answered.answered) / answered.all : null;
    const notAsAsked = [
      summary.downgradedCount > 0 ? `${formatCount(summary.downgradedCount)} downgraded` : '',
      summary.blockedCount > 0 ? `${formatCount(summary.blockedCount)} blocked` : '',
    ].filter(Boolean);
    const requestTone: Tone = answeredPct === null ? 'plain' : answeredPct >= 90 ? 'good' : answeredPct >= 75 ? 'plain' : 'warn';
    return [
      {
        id: 'spend',
        icon: DollarSign,
        label: 'Spend',
        value: summary.totalUsd,
        format: formatMoney,
        chip: change(summary.totalUsd, spentBefore, than, shortThan, period.range === '1d'),
      },
      onePerson
        ? { id: 'person', icon: Receipt, label: 'Per request', value: summary.avgCostPerRequestUsd, format: formatMoney }
        : {
            id: 'person',
            icon: Users,
            label: 'Per user',
            value: summary.avgCostPerActiveUserUsd,
            format: formatMoney,
            chip:
              summary.activeUsersCount === 0
                ? null
                : summary.activeUsersCount < 3 || !median
                  ? { text: `${formatCount(summary.activeUsersCount)} active ${summary.activeUsersCount === 1 ? 'user' : 'users'}` }
                  : { text: `Median: ${formatMoney(median)}`, shortText: `Median: ${formatMoney(median)}` },
          },
      {
        id: 'requests',
        icon: Zap,
        label: 'Requests',
        value: summary.requestCount,
        format: formatCount,
        chip:
          answeredPct !== null
            ? { text: `${formatShare(answeredPct)} completed`, shortText: `${formatShare(answeredPct)} completed`, tone: requestTone }
            : filtered && notAsAsked.length > 0
              ? { text: notAsAsked.join(', ') }
              : null,
      },
      {
        id: 'price',
        icon: Layers,
        label: 'Per 1M tokens',
        value: price,
        format: (v: number) => formatDisplayCurrency(v, { decimals: v > 0 && v < 0.1 ? 3 : 2 }),
        chip:
          priceChange !== null
            ? {
                text: priceChange === 0 ? `Same as ${than}` : `${priceChange > 0 ? '+' : '−'}${Math.abs(priceChange)}% on ${than}`,
                shortText: priceChange === 0 ? `Same vs ${shortThan}` : `${priceChange > 0 ? '+' : '−'}${Math.abs(priceChange)}% vs ${shortThan}`,
                tone: priceChange >= 5 ? 'warn' : priceChange <= -5 ? 'good' : 'plain',
                icon: priceChange === 0 ? undefined : priceChange > 0 ? TrendingUp : TrendingDown,
              }
            : summary.totalTokens > 0
              ? { text: `${formatTokenCount(summary.totalTokens)} tokens` }
              : null,
      },
    ];
  }, [summary, data.previousPeriod, data.adoption, before, than, shortThan, period.range, outcomes, spread, filtered, onePerson]);

  const options: ReadonlyArray<{ id: CostChart; label: string }> = onePerson
    ? [...CHARTS, { id: 'per_request', label: 'Per request' }]
    : CHARTS;

  return (
    <Card span={span} wide flush label="Cost over time" testId="costs-daily-chart">
      <KpiTabs
        items={kpis}
        active={FIGURE_OF[activeChart]}
        onChange={(id) => {
          if (id === 'person' && !onePerson) {
            onOpenPeople?.();
            return;
          }
          onChart(CHART_OF[id] ?? 'cost');
        }}
        label="Key figures"
      />
      <div className="relative px-[18px] pt-4 pb-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Segmented
            options={options}
            value={activeChart}
            onChange={onChart}
            label="Chart"
            testId="costs-chart-switch"
          />
          {!onePerson && peopleLink ? peopleLink : null}
        </div>
        <ChartBody key={activeChart} {...props} chart={activeChart} days={days} groups={groups} than={than} beside={span === 12} />
      </div>
      {!filtered && isThisMonth(period) && data.scope.effectiveLimitUsd && !data.scope.monthlyUncapped && span === 12 ? (
        <CapStrip data={data} limits={limits} />
      ) : null}
    </Card>
  );
}

/** How much of the cap is used, and where the month is likely to end. */
function CapStrip({ data, limits }: { data: ExtendedTokenUsageAnalyticsResponse; limits: Limits }) {
  const cap = data.scope.effectiveLimitUsd ?? 0;
  const used = cap > 0 ? (100 * data.summary.totalUsd) / cap : 0;
  const end = data.forecast && data.forecast.projectedEomUsd > 0 ? data.forecast.projectedEomUsd : null;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 border-t border-line px-[18px] py-3">
      <p className="font-mono-tabular text-small text-mid">
        <span className="font-semibold text-ink">{formatShare(used)}</span> of {formatMoney(cap)}
      </p>
      <div className="min-w-40 flex-1">
        <CapMeter usedPct={used} projectedPct={end === null ? null : (100 * end) / cap} thresholds={limits} label={data.scope.scopeName} />
      </div>
      {end === null ? null : <Chip tone={end >= cap * (limits.stop / 100) ? 'warn' : 'plain'}>Projected {formatMoney(end)}</Chip>}
    </div>
  );
}


function ChartBody({
  data,
  period,
  filtered,
  limits,
  chart,
  extra,
  onClearFilters,
  days,
  groups,
  than,
  beside,
}: CostChartCardProps & { days: DailyUsagePoint[]; groups: DayGroups; than: string; beside: boolean }) {
  const [modelScale, setModelScale] = useState<'usd' | 'pct'>('usd');
  const HEIGHT = beside ? 276 : 236;
  const outcomes = extra.data?.outcomesByDay;
  const place = `${data.scope.scopeName}, ${period.label.toLowerCase()}`;
  const legend = (items: Array<{ label: string; color: string }>) => <Legend items={items} />;
  const table = (columns: string[], cells: Array<(i: number) => string>): VizTable => ({
    columns: [groups.weekly ? 'Week' : 'Day', ...columns],
    rows: groups.titles.map((title, i) => [title, ...cells.map((c) => c(i))]),
  });
  const pick = (value: (d: DailyUsagePoint) => number) => groups.add(days.map(value));

  if (data.summary.requestCount === 0 && data.summary.totalUsd === 0) {
    return (
      <EmptyArt
        title={filtered ? 'Nothing matches these filters' : 'No usage in this period'}
        detail={filtered ? undefined : 'Spend appears here once users send requests through the gateway.'}
        action={
          filtered ? (
            <button type="button" className="ledger-btn-secondary" onClick={onClearFilters}>
              Clear filters
            </button>
          ) : undefined
        }
      />
    );
  }

  if (chart === 'by_model') {
    const modelDay = extra.data?.spendByModelDay;
    if (extra.error || (extra.data && !modelDay)) {
      return <LoadError what="Daily spend by model" detail={extra.error} onRetry={extra.retry} />;
    }
    if (!modelDay) {
      return (
        <div style={{ height: HEIGHT + 40 }}>
          <Skeleton className="h-full w-full" />
        </div>
      );
    }
    const sortedModels = [...modelDay.models]
      .filter((m) => m.totalUsd > 0 || m.dailyUsd.some((v) => v > 0))
      .sort((a, b) => b.totalUsd - a.totalUsd);
    if (modelDay.days.length === 0 || sortedModels.length === 0) {
      return (
        <EmptyArt
          title={filtered ? 'No model spend matches these filters' : 'No model spend in this period'}
          detail="Daily spend broken down by model appears here once requests are recorded."
          action={
            filtered ? (
              <button type="button" className="ledger-btn-secondary" onClick={onClearFilters}>
                Clear filters
              </button>
            ) : undefined
          }
        />
      );
    }
    const modelGroups = groupDays(modelDay.days);
    const topModels = sortedModels.slice(0, sortedModels.length > 6 ? 5 : 6);
    const restModels = sortedModels.slice(topModels.length);
    const stackedSeries: StackedAreaSeries[] = topModels.map((m, idx) => ({
      id: m.modelId,
      label: m.displayName || m.modelId,
      values: modelGroups.add(m.dailyUsd),
      color: MODEL_STACK_COLORS[idx] ?? SERIES_COLORS[idx % SERIES_COLORS.length],
    }));
    if (restModels.length > 0) {
      const restDaily = modelDay.days.map((_, dayIdx) =>
        restModels.reduce((sum, m) => sum + (m.dailyUsd[dayIdx] ?? 0), 0),
      );
      if (restDaily.some((v) => v > 0)) {
        stackedSeries.push({
          id: '__other_models__',
          label: `${restModels.length} other models`,
          values: modelGroups.add(restDaily),
          color: NEUTRAL_COLOR,
        });
      }
    }
    return (
      <StackedAreaChart
        label={`Daily spend by model for ${place}`}
        testId="costs-by-model-chart"
        height={HEIGHT}
        x={modelGroups.labels}
        titles={modelGroups.titles}
        series={stackedSeries}
        normalized={modelScale === 'pct'}
        formatValue={formatMoney}
        todayIsPartial={endsToday(period) && !modelGroups.weekly}
        header={
          <Segmented
            label="Model chart scale"
            testId="costs-by-model-scale"
            value={modelScale}
            onChange={setModelScale}
            options={[
              { id: 'usd', label: 'Spend' },
              { id: 'pct', label: 'Share (%)' },
            ]}
          />
        }
      />
    );
  }

  if (chart === 'total') {
    const usd = days.map((d) => d.totalUsd);
    const now = isThisMonth(period) && !filtered;
    const cap = (now || period.month !== null) && !filtered && !data.scope.monthlyUncapped ? data.scope.effectiveLimitUsd : null;
    const f = now ? data.forecast : undefined;
    let sum = 0;
    const sums = usd.map((v) => (sum += v));
    return (
      <RunningTotal
        label={`Running total for ${place}`}
        height={HEIGHT}
        days={days.map((d) => d.date)}
        dayTotals={usd}
        totalDays={now && f ? Math.max(f.daysInMonth, days.length) : days.length}
        capUsd={cap}
        projectedEndUsd={f && f.projectedEomUsd > 0 ? f.projectedEomUsd : null}
        lowUsd={f?.p10EomUsd}
        highUsd={f?.p90EomUsd}
        cheaperPct={limits.cheaper}
        stopPct={limits.stop}
        header={<span />}
        table={{ columns: ['Day', 'Spend', 'Cumulative spend'], rows: days.map((d, i) => [formatShortDate(d.date), formatMoney(d.totalUsd), formatMoney(sums[i])]) }}
      />
    );
  }

  if (chart === 'tokens') {
    const series = TOKEN_KINDS.map((k) => ({ id: k.id, label: k.label, color: colorFor('kind', k.id), values: pick((d) => d[k.usd]) }));
    const used = series.filter((s) => s.values.some((v) => v > 0));
    return (
      <ColumnChart
        label={`Token cost breakdown for ${place}`}
        height={HEIGHT}
        stacked
        x={groups.labels}
        titles={groups.titles}
        series={used}
        header={legend(used)}
        table={table([...series.map((s) => s.label), 'Tokens'], [...series.map((s) => (i: number) => formatMoney(s.values[i])), ((t) => (i: number) => formatTokenCount(t[i]))(pick((d) => d.totalTokens))])}
      />
    );
  }

  if (chart === 'savings') {
    const cache = pick((d) => d.cacheSavingsUsd);
    const cheaper = pick((d) => d.downgradeSavingsUsd);
    if (total(cache) + total(cheaper) <= 0) {
      return <EmptyArt title="No savings yet" detail="Prompt caching and model downgrades appear here as cost savings." />;
    }
    const series = [
      { id: 'cache', label: `Prompt cache ${formatMoney(total(cache))}`, short: 'Prompt cache', color: 'var(--viz-1)', values: cache },
      { id: 'cheaper', label: `Model downgrades ${formatMoney(total(cheaper))}`, short: 'Model downgrades', color: 'var(--viz-2)', values: cheaper },
    ].filter((s) => total(s.values) > 0);
    return (
      <ColumnChart
        label={`Saved, ${place}`}
        height={HEIGHT}
        stacked
        x={groups.labels}
        titles={groups.titles}
        series={series.map((s) => ({ ...s, label: s.short }))}
        header={legend(series)}
        table={table(series.map((s) => s.short), series.map((s) => (i: number) => formatMoney(s.values[i])))}
      />
    );
  }

  if (chart === 'requests') {
    const counts = pick((d) => d.requestCount);
    // The reasons are only known for requests through the gateway. Use them when they explain every request.
    const explained = outcomes && outcomes.keys.length === days.length && outcomeTotals(outcomes).all === total(counts) ? outcomes : null;
    const series = explained
      ? OUTCOME_KINDS.map((k) => ({ ...k, values: groups.add(explained[k.id]) })).filter((s) => total(s.values) > 0)
      : [{ id: 'requests', label: 'Requests', color: 'var(--viz-1)', values: counts }];
    return (
      <ColumnChart
        label={`Requests, ${place}`}
        height={HEIGHT}
        stacked
        format={formatCount}
        x={groups.labels}
        titles={groups.titles}
        series={series}
        header={legend(series)}
        table={table(['Requests', ...(explained ? series.map((s) => s.label) : [])], [(i) => formatCount(counts[i]), ...(explained ? series.map((s) => (i: number) => formatCount(s.values[i])) : [])])}
      />
    );
  }

  if (chart === 'per_request') {
    const requests = pick((d) => d.requestCount);
    const values = pick((d) => d.totalUsd).map((usd, i) => (requests[i] > 0 ? usd / requests[i] : null));
    return (
      <TrendChart
        label={`Cost per request, ${place}`}
        height={HEIGHT}
        x={groups.labels}
        series={[{ id: 'each', label: 'Per request', values, color: 'var(--viz-1)' }]}
        header={<span />}
        table={table(['Per request', 'Requests'], [(i) => (values[i] === null ? 'None' : formatMoney(values[i]!)), (i) => formatCount(requests[i])])}
      />
    );
  }

  const spend = pick((d) => d.totalUsd);
  const requests = pick((d) => d.requestCount);
  const tokens = pick((d) => d.totalTokens);
  const beforeAll = data.previousDailySeries ?? data.previousPeriod?.dailySeries ?? [];
  const past = beforeAll.some((d) => d.totalUsd > 0) ? groups.addNullable(days.map((_, i) => (i < beforeAll.length ? beforeAll[i].totalUsd : null))) : null;
  const current = { id: 'now', label: period.month || !isThisMonth(period) ? period.label : 'This month', color: 'var(--viz-1)', values: spend };
  const numbers = table(
    ['Spend', 'Tokens', 'Requests', ...(past ? [than] : [])],
    [(i) => formatMoney(spend[i]), (i) => formatTokenCount(tokens[i]), (i) => formatCount(requests[i]), ...(past ? [(i: number) => (past[i] === null ? '—' : formatMoney(past[i]!))] : [])],
  );
  if (days.length === 1) {
    return (
      <ColumnChart
        label={`Cost for ${place}`}
        height={HEIGHT}
        x={[...(past ? [than] : []), current.label]}
        series={[{ ...current, values: [...(past ? [past[0] ?? 0] : []), ...spend] }]}
        topLabels
        header={<span />}
        table={numbers}
      />
    );
  }
  // A few days of use make a poor line, so they become columns.
  if (spend.filter((v) => v > 0).length < 5 && !past) {
    return (
      <ColumnChart
        label={`Cost for ${place}`}
        height={HEIGHT}
        track={spend.length > 7}
        x={groups.labels}
        titles={groups.titles}
        series={[current]}
        header={<span />}
        table={numbers}
      />
    );
  }
  const series = [current, ...(past ? [{ id: 'before', label: than, color: 'var(--muted)', values: past, dashed: true }] : [])];
  return (
    <TrendChart
      label={`Cost for ${place}`}
      height={HEIGHT}
      x={groups.labels}
      series={series}
      todayIsPartial={endsToday(period) && !groups.weekly}
      header={legend(series)}
      table={numbers}
    />
  );
}

/** One dot for each person, by what they spent. */
export function PeopleSpreadChart({
  state,
  height,
  place,
  header,
  onSelect,
  selected,
}: {
  state: SeriesState;
  height: number;
  place: string;
  header?: ReactNode;
  onSelect?: (bin: PeopleBin, index: number) => void;
  selected?: number | readonly [first: number, last: number] | null;
}) {
  const spread = (state.data as SeriesResponse | null)?.peopleSpread;
  if (state.error || (state.data && !spread)) return <LoadError what="Spend per user" detail={state.error} onRetry={state.retry} />;
  if (!spread) return <div style={{ height: height + 40 }}><Skeleton className="h-full w-full" /></div>;
  if (spread.activeCount === 0) return <EmptyArt title="No user spend yet" detail="Per-user spend distribution appears once usage is recorded." />;
  return (
    <PeopleDots
      label={`Spend per user, ${place}`}
      height={height}
      bins={spread.bins}
      top={spread.top}
      onSelect={onSelect}
      selected={selected}
      header={header}
      table={{
        columns: ['Spend', 'Users'],
        rows: spread.bins.filter((b) => b.count > 0).map((b) => [`${formatMoney(b.fromUsd)} to ${formatMoney(b.toUsd)}`, formatCount(b.count)]),
      }}
    />
  );
}

