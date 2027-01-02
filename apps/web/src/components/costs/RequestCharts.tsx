import { useEffect, useMemo, useState } from 'react';
import { ListChecks, Timer } from 'lucide-react';
import { describeRequestOutcomes, describeSpeed, outcomeTotals, type DeepDiveReliabilityResponse } from '@agy/shared';
import { getDeepDiveReliability } from '../../api/deepDive';
import { formatShortDate } from '../../utils/format';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import {
  ColumnChart,
  PercentileBandChart,
  formatCount,
  type PercentileHorizontalItem,
  type PercentileTimeseriesPoint,
} from '../viz';
import { OUTCOME_KINDS } from './CostChartCard';
import { periodQueryParams } from './costsUtils';
import { useSeries } from './hooks';
import { groupDays } from './periods';

const seconds = (ms: number) => (ms > 0 && ms < 1000 ? `${Math.round(ms)} ms` : `${Number((ms / 1000).toFixed(1))} s`);
const HEIGHT = 216;

type LatencyMode = 'timeseries' | 'by_model';

/** What happened to requests, and P50 / P95 / P99 response latency percentiles. */
export function RequestCharts({
  scope,
  period,
  wait,
  provider,
  modelId,
  clientSurface,
}: {
  scope: SelectedScope;
  period: SelectedPeriod;
  wait: boolean;
  provider?: string;
  modelId?: string;
  clientSurface?: string;
}) {
  const [latencyMode, setLatencyMode] = useState<LatencyMode>('timeseries');
  const seriesFilters = useMemo(
    () => ({
      provider: provider && provider !== 'all' ? provider : undefined,
      modelId: modelId || undefined,
      clientSurface: clientSurface || undefined,
    }),
    [provider, modelId, clientSurface],
  );
  const state = useSeries(wait ? [] : ['outcomes_by_day'], scope, period, undefined, seriesFilters);

  const [reliability, setReliability] = useState<DeepDiveReliabilityResponse | null>(null);
  const [reliabilityLoading, setReliabilityLoading] = useState(false);
  const [reliabilityAttempt, setReliabilityAttempt] = useState(0);

  const { scopeType, scopeId } = scope;
  const { range, month, from, to, isCustomRange } = period;

  useEffect(() => {
    if (wait) return;
    const controller = new AbortController();
    setReliabilityLoading(true);
    getDeepDiveReliability(
      {
        scopeType,
        scopeId,
        ...periodQueryParams(period),
        provider: seriesFilters.provider,
        modelId: seriesFilters.modelId,
        clientSurface: seriesFilters.clientSurface,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setReliability(res);
      })
      .catch(() => {
        // Non-fatal: PercentileBandChart gracefully falls back to outcomesByDay P50/P95
        if (!controller.signal.aborted) setReliability(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setReliabilityLoading(false);
      });
    return () => controller.abort();
  }, [
    wait,
    scopeType,
    scopeId,
    range,
    month,
    from,
    to,
    isCustomRange,
    seriesFilters.provider,
    seriesFilters.modelId,
    seriesFilters.clientSurface,
    reliabilityAttempt,
  ]);

  const o = state.data?.outcomesByDay;
  const groups = useMemo(() => groupDays(o?.keys ?? []), [o]);
  const totals = o ? outcomeTotals(o) : null;
  const kinds =
    o && totals
      ? OUTCOME_KINDS.filter((k) => totals[k.id] > 0).map((k) => ({
          ...k,
          values: groups.add(o[k.id]),
          count: totals[k.id],
        }))
      : [];
  const failed = state.error || (state.data && !o);
  const column = groups.weekly ? 'Week' : 'Day';

  const days = useMemo(() => groupDays((o?.keys ?? []).slice(-62)), [o]);

  // Prefer P50/P95/P99 from `/api/v1/analytics/deep-dive/reliability`; fall back to outcomesByDay P50/P95.
  const latencyPoints = useMemo<PercentileTimeseriesPoint[]>(() => {
    const sloDays = (reliability?.sloDaily ?? []).slice(-62);
    const hasSloLatency = sloDays.some(
      (d) => d.p50LatencyMs !== null || d.p95LatencyMs !== null || d.p99LatencyMs !== null,
    );
    if (hasSloLatency) {
      return sloDays.map((d) => ({
        label: formatShortDate(d.date),
        p50: d.p50LatencyMs,
        p95: d.p95LatencyMs,
        p99: d.p99LatencyMs,
      }));
    }
    if (!o) return [];
    const p50Slice = o.p50Ms.slice(-62);
    const p95Slice = o.p95Ms.slice(-62);
    return days.labels.map((label, i) => ({
      label,
      p50: p50Slice[i] ?? null,
      p95: p95Slice[i] ?? null,
    }));
  }, [reliability, o, days.labels]);

  const modelLatencyItems = useMemo<PercentileHorizontalItem[]>(() => {
    const rows = (reliability?.byModel ?? [])
      .filter((m) => m.p50LatencyMs !== null || m.p95LatencyMs !== null)
      .sort((a, b) => (b.p95LatencyMs ?? 0) - (a.p95LatencyMs ?? 0))
      .slice(0, 7);
    return rows.map((m) => ({
      id: m.modelId,
      label: m.displayName || m.modelId,
      subtitle: `${formatCount(m.requestCount)} ${m.requestCount === 1 ? 'request' : 'requests'}`,
      p50: m.p50LatencyMs,
      p95: m.p95LatencyMs,
      p99: m.p99LatencyMs,
      count: m.requestCount,
      color: colorFor('vendor', m.provider),
    }));
  }, [reliability]);

  const effectiveLatencyMode: LatencyMode =
    latencyMode === 'by_model' && modelLatencyItems.length > 0 ? 'by_model' : 'timeseries';

  const answeredPoints = latencyPoints.filter((pt) => pt.p50 !== null || pt.p95 !== null);
  const p50SeriesForFinding = latencyPoints.map((pt) => pt.p50);
  const latencySummary = reliability?.summary;

  const outcomesPlaceholder = failed ? (
    <LoadError what="Requests by day" detail={state.error} onRetry={state.retry} />
  ) : !o ? (
    <Skeleton className="h-[248px] w-full" />
  ) : totals?.all === 0 ? (
    <EmptyArt size="sm" title="No requests in this period" />
  ) : null;

  const latencyLoading = !o && reliabilityLoading && !reliability;

  return (
    <>
      <Card
        span={6}
        wide
        icon={ListChecks}
        title="Request outcomes"
        finding={o ? describeRequestOutcomes(o) : null}
        info="Each request is counted once. Downgraded and blocked outcomes reflect budget and guardrail policies. Canceled includes client disconnects."
        testId="costs-requests-outcomes"
      >
        {outcomesPlaceholder ?? (
          <ColumnChart
            label="Requests by outcome and day"
            height={HEIGHT}
            stacked
            track={
              groups.labels.length > 7 &&
              (o?.keys ?? []).filter((_, i) => kinds.some((k) => o![k.id][i] > 0)).length < 5
            }
            format={formatCount}
            x={groups.labels}
            titles={groups.titles}
            series={kinds}
            header={
              <Legend
                items={kinds.map((k) => ({
                  label: k.label,
                  color: k.color,
                  display: formatCount(k.count),
                }))}
              />
            }
            table={{
              columns: [column, ...kinds.map((k) => k.label)],
              rows: groups.titles.map((t, i) => [t, ...kinds.map((k) => formatCount(k.values[i]))]),
            }}
          />
        )}
      </Card>
      <Card
        span={6}
        wide
        icon={Timer}
        title="Response latency"
        finding={answeredPoints.length >= 5 ? describeSpeed(p50SeriesForFinding) : null}
        info="Typical, slowest 5%, and slowest 1% response latency for completed model requests over the last 62 days."
        action={
          modelLatencyItems.length > 1 ? (
            <Segmented
              label="Latency chart view"
              testId="costs-requests-latency-mode"
              value={effectiveLatencyMode}
              onChange={setLatencyMode}
              options={[
                { id: 'timeseries', label: 'Over time' },
                { id: 'by_model', label: 'By model' },
              ]}
            />
          ) : undefined
        }
        testId="costs-requests-speed"
      >
        {failed && !reliability ? (
          <LoadError
            what="Response latency"
            detail={state.error}
            onRetry={() => {
              state.retry();
              setReliabilityAttempt((n) => n + 1);
            }}
          />
        ) : latencyLoading ? (
          <Skeleton className="h-[248px] w-full" />
        ) : answeredPoints.length === 0 && modelLatencyItems.length === 0 ? (
          <EmptyArt size="sm" title="No latency data in this period" />
        ) : effectiveLatencyMode === 'by_model' ? (
          <PercentileBandChart
            mode="horizontal"
            label="Response latency by model"
            testId="costs-requests-latency-band"
            items={modelLatencyItems}
            format={seconds}
            labels={{ p50: 'Typical', p95: 'Slowest 5%', p99: 'Slowest 1%' }}
          />
        ) : (
          <PercentileBandChart
            mode="timeseries"
            label="Response latency over time"
            testId="costs-requests-latency-band"
            height={HEIGHT}
            points={latencyPoints}
            format={seconds}
            labels={{ p50: 'Typical', p95: 'Slowest 5%', p99: 'Slowest 1%' }}
            header={
              latencySummary &&
              (latencySummary.p50LatencyMs !== null || latencySummary.p95LatencyMs !== null) ? (
                <span className="font-mono-tabular text-caption text-mid">
                  {latencySummary.p50LatencyMs !== null ? `Typical ${seconds(latencySummary.p50LatencyMs)}` : ''}
                  {latencySummary.p95LatencyMs !== null ? ` · Slowest 5% ${seconds(latencySummary.p95LatencyMs)}` : ''}
                  {latencySummary.p99LatencyMs !== null ? ` · Slowest 1% ${seconds(latencySummary.p99LatencyMs)}` : ''}
                </span>
              ) : undefined
            }
          />
        )}
      </Card>
    </>
  );
}
