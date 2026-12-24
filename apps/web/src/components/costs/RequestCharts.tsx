import { useMemo } from 'react';
import { ListChecks, Timer } from 'lucide-react';
import { describeRequestOutcomes, describeSpeed, outcomeTotals } from '@agy/shared';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { ColumnChart, TrendChart, formatCount } from '../viz';
import { OUTCOME_KINDS } from './CostChartCard';
import { useSeries } from './hooks';
import { groupDays } from './periods';

const seconds = (ms: number) => (ms > 0 && ms < 1000 ? `${Math.round(ms)} ms` : `${Number((ms / 1000).toFixed(1))} s`);
const HEIGHT = 208;

/** What happened to requests, and how long answers took, for each day. */
export function RequestCharts({ scope, period, wait }: { scope: SelectedScope; period: SelectedPeriod; wait: boolean }) {
  const state = useSeries(wait ? [] : ['outcomes_by_day'], scope, period);
  const o = state.data?.outcomesByDay;
  const groups = useMemo(() => groupDays(o?.keys ?? []), [o]);
  const totals = o ? outcomeTotals(o) : null;
  const kinds = o && totals ? OUTCOME_KINDS.filter((k) => totals[k.id] > 0).map((k) => ({ ...k, values: groups.add(o[k.id]), count: totals[k.id] })) : [];
  const answered = o ? o.p50Ms.filter((ms) => ms !== null).length : 0;
  const failed = state.error || (state.data && !o);
  const column = groups.weekly ? 'Week' : 'Day';

  // Each day has its own response times, so a long period shows days instead of weeks.
  const days = useMemo(() => groupDays((o?.keys ?? []).slice(-62)), [o]);
  const typical = (o?.p50Ms ?? []).slice(-62);
  const slow = (o?.p95Ms ?? []).slice(-62);
  const speed = [
    { id: 'typical', label: 'Half are faster', color: 'var(--viz-1)', values: typical },
    { id: 'slow', label: 'Slowest 5%', color: 'var(--viz-3)', values: slow },
  ];

  const placeholder = failed ? (
    <LoadError what="Requests by day" detail={state.error} onRetry={state.retry} />
  ) : !o ? (
    <Skeleton className="h-[248px] w-full" />
  ) : totals?.all === 0 ? (
    <EmptyArt size="sm" title="No requests in this period" />
  ) : null;

  return (
    <>
      <Card
        span={7}
        wide
        icon={ListChecks}
        title="What happened to requests"
        finding={o ? describeRequestOutcomes(o) : null}
        info="Every request is counted once. Moved to a cheaper model and stopped come from your budgets and rules. Ended early means the person stopped it, or the model refused it."
        testId="costs-requests-outcomes"
      >
        {placeholder ?? (
          <ColumnChart
            label="Requests by result and day"
            height={HEIGHT}
            stacked
            track={groups.labels.length > 7 && (o?.keys ?? []).filter((_, i) => kinds.some((k) => o![k.id][i] > 0)).length < 5}
            format={formatCount}
            x={groups.labels}
            titles={groups.titles}
            series={kinds}
            header={<Legend items={kinds.map((k) => ({ label: k.label, color: k.color, display: formatCount(k.count) }))} />}
            table={{ columns: [column, ...kinds.map((k) => k.label)], rows: groups.titles.map((t, i) => [t, ...kinds.map((k) => formatCount(k.values[i]))]) }}
          />
        )}
      </Card>
      <Card
        span={5}
        wide
        icon={Timer}
        title="How long answers take"
        finding={o && answered >= 5 ? describeSpeed(o.p50Ms) : null}
        info="Only requests that reached a model. Long answers take longer, so this also depends on what people ask for. Shows at most the last 62 days."
        testId="costs-requests-speed"
      >
        {placeholder ??
          (answered === 0 ? (
            <EmptyArt size="sm" title="No answers in this period" />
          ) : answered < 5 ? (
            <ColumnChart
              label="Response time by day"
              height={HEIGHT}
              format={seconds}
              track={days.labels.length > 7}
              x={days.labels}
              series={speed.map((s) => ({ ...s, values: s.values.map((v) => v ?? 0) }))}
              header={<Legend items={speed} />}
              table={{ columns: ['Day', ...speed.map((s) => s.label)], rows: days.titles.map((t, i) => [t, ...speed.map((s) => (s.values[i] === null ? 'None' : seconds(s.values[i]!)))]) }}
            />
          ) : (
            <TrendChart
              label="Response time by day"
              height={HEIGHT}
              format={seconds}
              x={days.labels}
              series={speed}
              header={<Legend items={speed} />}
              table={{ columns: ['Day', ...speed.map((s) => s.label)], rows: days.titles.map((t, i) => [t, ...speed.map((s) => (s.values[i] === null ? 'None' : seconds(s.values[i]!)))]) }}
            />
          ))}
      </Card>
    </>
  );
}
