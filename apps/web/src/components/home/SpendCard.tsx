import { CalendarDays, Flag, Sparkle, TrendingDown, Users, Wallet } from 'lucide-react';
import type { HomeSummaryResponse, MonthSummaryResult } from '@agy/shared';
import { Link, useRoute } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { KpiTabs, type KpiItem } from '../ui/KpiTabs';
import { Legend } from '../ui/Bars';
import { linkClass } from '../ui/Page';
import { ColumnChart, RunningTotal, TrendChart, formatCount, formatMoney, formatMoneyShort, type VizTable } from '../viz';
import { previousName, shortDay, weekendIndexes } from './days';

type ChartId = 'total' | 'day' | 'saved' | 'people';
const CHARTS: readonly ChartId[] = ['total', 'day', 'saved', 'people'];

const sum = (values: readonly number[]) => values.reduce((n, v) => n + v, 0);
const pctText = (v: number) => (v > 0 && v < 1 ? '<1%' : `${Math.round(v)}%`);

/** With spend on this many days or fewer, a line says little. Columns show the days themselves. */
export const FEW_DAYS = 3;

/** Four figures about the month. Choosing one switches the chart below it. */
export function SpendCard({ home, summary, height = 286 }: { home: HomeSummaryResponse; summary: MonthSummaryResult; height?: number }) {
  const { route, setParams } = useRoute();
  const { access } = useSession();
  const active = CHARTS.find((id) => id === route.params.chart) ?? 'total';

  const days = home.dailySeries;
  const dates = days.map((d) => d.date);
  const x = dates.map(shortDay);
  const spend = days.map((d) => d.totalUsd);
  const saved = days.map((d) => d.savedUsd);
  const people = days.map((d) => d.activeUsers);
  const requests = days.map((d) => d.requestCount);
  const isPerson = home.scope.scopeType === 'user';
  const before = days.map((_, i) => home.previousDays[i]?.totalUsd ?? 0);
  const hasBefore = home.previousDays.some((d) => d.totalUsd > 0);
  const current = !home.isPastMonth;
  const few = current && spend.filter((v) => v > 0).length <= FEW_DAYS;
  const forecast = current && summary.forecastFormatted !== null;
  const cap = home.scope.monthlyUncapped ? null : home.scope.effectiveLimitUsd;
  const total = home.spend.totalUsd;

  let run = 0;
  const running = spend.map((v) => (run += v));
  // Today is not over, so it would pull the average down.
  const whole = current && spend.length > 1 ? spend.slice(0, -1) : spend;
  const recent = current ? whole.slice(-7) : whole;
  const perDay = recent.length > 0 ? sum(recent) / recent.length : 0;
  const { activeUsersMonthCount: activePeople, provisionedUsersCount: allPeople } = home.adoption;
  const savedPct = home.saved.listUsd > 0 ? (100 * home.saved.totalUsd) / home.saved.listUsd : 0;

  const items: KpiItem[] = [
    {
      id: 'total',
      icon: Wallet,
      label: current ? 'Spent so far' : 'Spent',
      value: total,
      format: formatMoney,
      chip: cap ? { text: `${pctText((100 * total) / cap)} of limit`, tone: total >= cap ? 'bad' : 'blue' } : { text: 'Uncapped' },
      spark: few ? undefined : running,
    },
    few
      ? {
          id: 'day',
          icon: Flag,
          label: 'Projected month end',
          value: forecast ? home.forecast.projectedEndUsd : 0,
          format: formatMoney,
          display: forecast ? undefined : 'Pending',
          chip: forecast
            ? { text: `${formatMoneyShort(home.forecast.likelyLowUsd)} to ${formatMoneyShort(home.forecast.likelyHighUsd)}` }
            : { text: 'Insufficient data' },
        }
      : {
          id: 'day',
          icon: Flag,
          label: 'Daily average',
          value: perDay,
          format: formatMoney,
          chip: { text: current && recent.length >= 7 ? '7-day average' : 'Average' },
          spark: spend,
        },
    {
      id: 'saved',
      icon: Sparkle,
      label: 'Saved',
      value: home.saved.totalUsd,
      format: formatMoney,
      chip:
        home.saved.totalUsd > 0
          ? { text: `${pctText(savedPct)} off list`, tone: 'good', icon: TrendingDown }
          : { text: 'No savings yet' },
      spark: few || home.saved.totalUsd <= 0 ? undefined : saved,
      sparkColor: 'var(--good-fill)',
    },
    isPerson
      ? {
          id: 'people',
          icon: CalendarDays,
          label: 'Active days',
          value: requests.filter((n) => n > 0).length,
          format: formatCount,
          chip: { text: `of ${days.length}` },
          spark: few ? undefined : requests,
        }
      : {
          id: 'people',
          icon: Users,
          label: 'Active users',
          value: activePeople,
          format: formatCount,
          chip: { text: `of ${formatCount(allPeople)}` },
          spark: few ? undefined : people,
        },
  ];

  const table: VizTable = {
    columns: [
      { label: 'Day' },
      { label: 'Spent', align: 'right' },
      ...(hasBefore ? [{ label: `Same day, ${previousName(home)}`, align: 'right' as const }] : []),
      { label: 'Requests', align: 'right' },
      { label: 'Saved', align: 'right' },
      ...(isPerson ? [] : [{ label: 'Active users', align: 'right' as const }]),
    ],
    rows: days.map((d, i) => [
      shortDay(d.date),
      formatMoney(d.totalUsd),
      ...(hasBefore ? [formatMoney(before[i])] : []),
      formatCount(d.requestCount),
      formatMoney(d.savedUsd),
      ...(isPerson ? [] : [formatCount(d.activeUsers)]),
    ]),
  };

  const runningTotal = (
    <RunningTotal
      label="Spend added up day by day"
      days={dates}
      dayTotals={spend}
      totalDays={home.forecast.daysInMonth}
      height={height}
      capUsd={cap}
      projectedEndUsd={forecast ? home.forecast.projectedEndUsd : null}
      lowUsd={home.forecast.likelyLowUsd}
      highUsd={home.forecast.likelyHighUsd}
      cheaperPct={home.scope.downgradePct}
      stopPct={home.scope.hardStopPct}
      watchOnly={home.scope.enforcementMode === 'shadow'}
      table={table}
      header={few ? <p className="text-small text-mid">Cumulative spend and projection</p> : undefined}
    />
  );

  const first = days.find((d) => d.totalUsd > 0 || d.requestCount > 0);
  const highest = spend.indexOf(Math.max(...spend));
  const facts = (items: Array<[label: string, value: string]>) => (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-small text-mid">
      {items.map(([label, value]) => (
        <div key={label} className="flex gap-1.5">
          <dt>{label}</dt>
          <dd className="font-mono-tabular font-semibold text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );

  const chart = () => {
    if (home.spend.requestCount === 0 && total === 0) {
      return (
        <EmptyArt
          title={current ? 'No requests yet' : 'No requests in this month'}
          detail={current ? 'Spend, savings, and active users appear here once requests are recorded.' : undefined}
          className="min-h-[326px]"
        />
      );
    }
    switch (active) {
      case 'total':
        return few ? (
          <ColumnChart
            label="Spend by day"
            x={x}
            series={[{ id: 'spend', label: 'Spent', values: spend, color: 'var(--viz-1)' }]}
            track
            topLabels={(i) => (i === highest ? formatMoney(spend[i]) : '')}
            height={height}
            table={table}
            header={<p className="text-small text-mid">{first ? `First requests on ${shortDay(first.date)}` : 'By day'}</p>}
          />
        ) : (
          runningTotal
        );
      case 'day':
        return few ? (
          runningTotal
        ) : (
          <TrendChart
            label="Spend by day"
            x={x}
            series={[
              { id: 'now', label: current ? 'This month' : 'Selected month', values: spend, color: 'var(--viz-1)' },
              ...(hasBefore
                ? [{ id: 'before', label: previousName(home), values: before, color: 'var(--muted)', dashed: true }]
                : []),
            ]}
            todayIsPartial={current}
            height={height}
            table={table}
            header={
              <Legend
                items={[
                  { label: current ? 'This month' : 'Selected month', color: 'var(--viz-1)' },
                  ...(hasBefore ? [{ label: previousName(home).replace(/^the/, 'The'), color: 'var(--muted)' }] : []),
                ]}
              />
            }
          />
        );
      case 'saved':
        return (
          <ColumnChart
            label="Saved by day"
            x={x}
            series={[{ id: 'saved', label: 'Saved', values: saved, color: 'var(--good-fill)' }]}
            track={few}
            height={height}
            table={table}
            header={facts([
              ['List price', formatMoney(home.saved.listUsd)],
              ['Actual spend', formatMoney(total)],
            ])}
          />
        );
      case 'people':
        return (
          <ColumnChart
            label={isPerson ? 'Requests by day' : 'Active users by day'}
            x={x}
            series={[
              isPerson
                ? { id: 'requests', label: 'Requests', values: requests, color: 'var(--viz-1)' }
                : { id: 'people', label: 'Active users', values: people, color: 'var(--viz-1)' },
            ]}
            format={formatCount}
            mutedIndexes={weekendIndexes(dates)}
            track={few}
            height={height}
            table={table}
            header={
              isPerson ? (
                facts([['Requests', formatCount(home.spend.requestCount)]])
              ) : (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  {facts([
                    ['Spend per active user', activePeople > 0 ? formatMoney(home.adoption.avgSpendPerActiveUserUsd) : '—'],
                    ...(activePeople >= 10
                      ? [['Top 10% of users', `${Math.round(home.adoption.top10PctSpendShare)}% of spend`] as [string, string]]
                      : []),
                  ])}
                  {canOpenPage('adoption', access) ? (
                    <Link to={{ page: 'adoption' }} className={`${linkClass} text-small`}>
                      View adoption
                    </Link>
                  ) : null}
                </div>
              )
            }
          />
        );
    }
  };

  return (
    <Card span={8} wide flush label="Spend this month" testId="home-spend-card">
      <KpiTabs
        label="Spend metrics"
        items={items}
        active={active}
        onChange={(id) => setParams({ chart: id === 'total' ? undefined : id }, { replace: true })}
      />
      <div key={active} className="anim-fade px-[18px] pt-3 pb-3.5 [--d:0ms]">
        {chart()}
      </div>
    </Card>
  );
}
