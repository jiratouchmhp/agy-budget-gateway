import { useMemo } from 'react';
import type { ScopeType } from '@agy/shared';
import { TrendingUp } from 'lucide-react';
import { getMonthPace, type MonthPaceResponse } from '../../api/deepDive';
import { formatShortDate } from '../../utils/format';
import { Loaded } from '../finops/parts';
import { useRequest } from '../finops/useRequest';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { SeriesPathChart, formatMoney, type PathSeries, type VizTable } from '../viz';

type PaceMonth = MonthPaceResponse['months'][number];

const COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--subtle)'];
const monthName = (key: string) =>
  new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
const dateOf = (m: PaceMonth, i: number) =>
  new Date(Date.parse(`${m.startDate}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
const last = <T,>(list: readonly T[]) => list[list.length - 1];

/** Today is not over, so the running month is compared up to yesterday, with the same days of the month before. */
export function describePace(months: readonly PaceMonth[], currentMonth: string): string | null {
  const now = months.find((m) => m.month === currentMonth);
  if (!now) return months.length > 0 ? 'Nothing spent yet this month.' : null;
  const spent = last(now.runningUsd) ?? 0;
  const before = [...months].reverse().find((m) => m.month < currentMonth);
  if (!before) return `**${formatMoney(spent)}** so far this month. There is no earlier month to compare with yet.`;
  // The last day of the running month is always today.
  const days = now.runningUsd.length - 1;
  if (days < 1) return `**${formatMoney(spent)}** so far. The month started today, so there is nothing to compare yet.`;
  const done = now.runningUsd[days - 1];
  const then = before.runningUsd[Math.min(days, before.runningUsd.length) - 1] ?? 0;
  const name = monthName(before.month);
  const start = `**${formatMoney(spent)}** so far. Up to yesterday: **${formatMoney(done)}**`;
  if (then <= 0) return `${start}. ${name} had no spend yet by that day.`;
  const pct = Math.round((100 * (done - then)) / then);
  if (pct === 0) return `${start}, the same as by that day in ${name}.`;
  return `${start}, **${Math.abs(pct)}% ${pct > 0 ? 'more' : 'less'}** than the **${formatMoney(then)}** by that day in ${name}.`;
}

export function pacePaths(months: readonly PaceMonth[], currentMonth: string): PathSeries[] {
  return [...months].reverse().map((m, i) => ({
    id: m.month,
    label: monthName(m.month),
    color: COLORS[i % COLORS.length],
    points: m.runningUsd.map((usd, d) => ({
      id: String(d + 1),
      label: formatShortDate(dateOf(m, d)),
      x: d + 1,
      y: usd,
      ring: m.month === currentMonth && d === m.runningUsd.length - 1,
    })),
  }));
}

function paceTable(months: readonly PaceMonth[]): VizTable {
  const shown = [...months].reverse();
  const days = Math.max(...shown.map((m) => m.runningUsd.length));
  return {
    columns: ['Day', ...shown.map((m) => monthName(m.month))],
    rows: Array.from({ length: days }, (_, d) => [
      String(d + 1),
      ...shown.map((m) => (d < m.runningUsd.length ? formatMoney(m.runningUsd[d]) : '—')),
    ]),
  };
}

/** Is this month running ahead of the months before it? */
export function MonthPaceCard({
  scopeType,
  scopeId,
  version = 0,
  initialData,
}: {
  scopeType: ScopeType;
  scopeId: string;
  version?: number;
  initialData?: MonthPaceResponse;
}) {
  const live = useRequest(initialData ? null : `${scopeType}|${scopeId}|${version}`, (signal) =>
    getMonthPace({ scopeType, scopeId }, { signal }),
  );
  const request = initialData ? { ...live, data: initialData } : live;
  const data = request.data;
  const months = useMemo(() => data?.months ?? [], [data]);
  const series = useMemo(() => pacePaths(months, data?.currentMonth ?? ''), [months, data?.currentMonth]);
  // One month on its own compares with nothing, and the page already shows this month's trend.
  const single = data !== null && data !== undefined && months.length === 1;
  const days = Math.max(28, ...months.map((m) => m.days));
  if (single) return null;
  return (
    <Card
      span={12}
      wide
      icon={TrendingUp}
      title="This month against earlier months"
      finding={data ? describePace(months, data.currentMonth) : null}
      info="Spend added up day by day. A line above the others means the month is running ahead. The last dot of this month is today, which is not over yet."
      testId="month-pace-card"
    >
      <Loaded request={request} what="Monthly spend" height={300}>
        {() =>
          series.length === 0 ? (
            <EmptyArt size="sm" title="No spend in the last three months" detail="Monthly spend appears here once requests are recorded." />
          ) : (
            <SeriesPathChart
              label="Spend added up by day of the month"
              testId="month-pace-chart"
              height={300}
              series={series}
              dots="ends"
              xLabel="Day of the month"
              xFormat={(v) => String(Math.round(v))}
              xRange={[1, days]}
              xTicks={[1, 8, 15, 22, 29]}
              yLabel="Spend so far"
              yKind="value"
              yFormat={formatMoney}
              table={paceTable(months)}
            />
          )
        }
      </Loaded>
    </Card>
  );
}
