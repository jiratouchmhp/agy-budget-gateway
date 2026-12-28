import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  formatMs,
  type DeepDiveReliabilityResponse,
  type ModelCatalogEntry,
  type ModelReliabilityRow,
  type SpendByModelDaySeries,
} from '@agy/shared';
import { Layers, Timer } from 'lucide-react';
import { getDeepDiveReliability, type ModelEffortsResponse } from '../../../api/deepDive';
import { getSeries } from '../../../api/series';
import { useSession } from '../../../session';
import { formatPercent } from '../../../utils/format';
import { periodQueryParams } from '../../costs/costsUtils';
import { endsToday, groupDays } from '../../costs/periods';
import { Card, Grid } from '../../ui/Card';
import { NEUTRAL_COLOR, SERIES_COLORS, colorFor } from '../../ui/colors';
import { EmptyArt } from '../../ui/EmptyArt';
import { Segmented } from '../../ui/KpiTabs';
import { LoadError, Skeleton } from '../../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../../ui/ScopeBar';
import {
  PercentileBandChart,
  StackedAreaChart,
  formatCount,
  formatMoney,
  type PercentileHorizontalItem,
  type StackedAreaSeries,
} from '../../viz';
import { ModelEffortCard } from './ModelEffortCard';

export type LatencyMetricView = 'total' | 'ttft';
export type MigrationScale = 'usd' | 'pct';

const MIGRATION_COLORS = [
  'var(--viz-1)',
  'var(--viz-2)',
  'var(--viz-3)',
  'var(--viz-4)',
  'var(--heat-3)',
] as const;

const formatLatencyReadout = (ms: number) => formatMs(ms);

/** Maps reliability rows into horizontal percentile bars for either total latency or first response. */
export function buildModelLatencyItems(
  rows: readonly ModelReliabilityRow[],
  metric: LatencyMetricView,
  modelNames?: ReadonlyMap<string, string>,
): PercentileHorizontalItem[] {
  return rows
    .filter((row) =>
      metric === 'ttft'
        ? row.p50TtftMs !== null || row.p95TtftMs !== null
        : row.p50LatencyMs !== null || row.p95LatencyMs !== null || row.p99LatencyMs !== null,
    )
    .sort((a, b) => {
      const valA = metric === 'ttft' ? (a.p95TtftMs ?? a.p50TtftMs ?? 0) : (a.p95LatencyMs ?? a.p50LatencyMs ?? 0);
      const valB = metric === 'ttft' ? (b.p95TtftMs ?? b.p50TtftMs ?? 0) : (b.p95LatencyMs ?? b.p50LatencyMs ?? 0);
      return valB - valA || b.requestCount - a.requestCount;
    })
    .slice(0, 10)
    .map((row) => ({
      id: row.modelId,
      label: modelNames?.get(row.modelId) ?? row.displayName ?? row.modelId,
      subtitle: `${formatCount(row.requestCount)} requests · ${formatPercent(row.availabilityPct, 1)} available`,
      p50: metric === 'ttft' ? row.p50TtftMs : row.p50LatencyMs,
      p95: metric === 'ttft' ? row.p95TtftMs : row.p95LatencyMs,
      p99: metric === 'ttft' ? null : row.p99LatencyMs,
      count: row.requestCount,
      color: colorFor('vendor', row.provider),
    }));
}

/** Transforms daily model spend series into stacked area series (top 5 models + Other). */
export function buildModelMigrationSeries(
  modelDay: SpendByModelDaySeries,
  modelNames?: ReadonlyMap<string, string>,
): {
  labels: string[];
  titles: string[];
  weekly: boolean;
  series: StackedAreaSeries[];
  topModelName: string | null;
  topModelSharePct: number;
  biggestShift: { name: string; fromPct: number; toPct: number } | null;
} {
  const sorted = [...modelDay.models]
    .filter((m) => m.totalUsd > 0 || m.dailyUsd.some((v) => v > 0))
    .sort((a, b) => b.totalUsd - a.totalUsd);

  if (modelDay.days.length === 0 || sorted.length === 0) {
    return {
      labels: [],
      titles: [],
      weekly: false,
      series: [],
      topModelName: null,
      topModelSharePct: 0,
      biggestShift: null,
    };
  }

  const groups = groupDays(modelDay.days);
  const top = sorted.slice(0, sorted.length > 6 ? 5 : 6);
  const rest = sorted.slice(top.length);

  const series: StackedAreaSeries[] = top.map((m, idx) => ({
    id: m.modelId,
    label: modelNames?.get(m.modelId) ?? m.displayName ?? m.modelId,
    values: groups.add(m.dailyUsd),
    color: MIGRATION_COLORS[idx] ?? SERIES_COLORS[idx % SERIES_COLORS.length],
  }));

  if (rest.length > 0) {
    const restDaily = modelDay.days.map((_, dayIdx) =>
      rest.reduce((sum, m) => sum + (m.dailyUsd[dayIdx] ?? 0), 0),
    );
    if (restDaily.some((v) => v > 0)) {
      series.push({
        id: '__other_models__',
        label: `${rest.length} other models`,
        values: groups.add(restDaily),
        color: NEUTRAL_COLOR,
      });
    }
  }

  const grandTotal = sorted.reduce((s, m) => s + m.totalUsd, 0);
  const lead = sorted[0];
  const topModelName = lead ? (modelNames?.get(lead.modelId) ?? lead.displayName ?? lead.modelId) : null;
  const topModelSharePct = grandTotal > 0 && lead ? (100 * lead.totalUsd) / grandTotal : 0;

  let biggestShift: { name: string; fromPct: number; toPct: number } | null = null;
  if (modelDay.days.length >= 4 && top.length >= 2) {
    const split = Math.floor(modelDay.days.length / 2);
    const sumSlice = (arr: readonly number[], start: number, end: number) =>
      arr.slice(start, end).reduce((s, v) => s + Math.max(0, v), 0);
    const firstTotal = sorted.reduce((s, m) => s + sumSlice(m.dailyUsd, 0, split), 0);
    const secondTotal = sorted.reduce((s, m) => s + sumSlice(m.dailyUsd, split, modelDay.days.length), 0);
    if (firstTotal > 0 && secondTotal > 0) {
      let bestDelta = 0;
      for (const m of top) {
        const firstPct = (100 * sumSlice(m.dailyUsd, 0, split)) / firstTotal;
        const secondPct = (100 * sumSlice(m.dailyUsd, split, modelDay.days.length)) / secondTotal;
        const delta = Math.abs(secondPct - firstPct);
        if (delta >= 5 && delta > bestDelta) {
          bestDelta = delta;
          biggestShift = {
            name: modelNames?.get(m.modelId) ?? m.displayName ?? m.modelId,
            fromPct: Math.round(firstPct),
            toPct: Math.round(secondPct),
          };
        }
      }
    }
  }

  return {
    labels: groups.labels,
    titles: groups.titles,
    weekly: groups.weekly,
    series,
    topModelName,
    topModelSharePct,
    biggestShift,
  };
}

function describeLatencyComparison(items: readonly PercentileHorizontalItem[], metric: LatencyMetricView): string | null {
  if (items.length === 0) return null;
  const withP50 = items.filter((i) => typeof i.p50 === 'number');
  if (withP50.length === 0) return null;
  const fastest = [...withP50].sort((a, b) => (a.p50 ?? Infinity) - (b.p50 ?? Infinity))[0];
  const slowest = items[0];
  const kind = metric === 'ttft' ? 'first response' : 'typical response';
  if (items.length === 1 || fastest.id === slowest.id) {
    return `**${fastest.label}** answers in **${formatLatencyReadout(fastest.p50 ?? 0)}** (${kind}).`;
  }
  return `**${fastest.label}** leads at **${formatLatencyReadout(fastest.p50 ?? 0)}** ${kind}; **${slowest.label}** reaches **${formatLatencyReadout(slowest.p95 ?? slowest.p50 ?? 0)}** in the slowest 5%.`;
}

export interface ModelDeepDiveSectionProps {
  models: readonly ModelCatalogEntry[];
  modelNames: ReadonlyMap<string, string>;
  scope: SelectedScope | null;
  period: SelectedPeriod;
  onOpenModel: (modelId: string) => void;
  /** Optional injected snapshots for testing without network requests. */
  initialReliability?: DeepDiveReliabilityResponse | null;
  initialSpendByModelDay?: SpendByModelDaySeries | null;
  initialEfforts?: ModelEffortsResponse;
}

/**
 * Response time, cost and speed at each effort level, and daily spend migration
 * for the Model Catalog.
 */
export function ModelDeepDiveSection({
  models,
  modelNames,
  scope,
  period,
  onOpenModel,
  initialReliability,
  initialSpendByModelDay,
  initialEfforts,
}: ModelDeepDiveSectionProps) {
  const { can, role, treeError } = useSession();
  const canViewAnalytics = can.canViewOrgAndFinops && role !== 'developer';
  const isInjected = initialReliability !== undefined || initialSpendByModelDay !== undefined;

  const [metric, setMetric] = useState<LatencyMetricView>('total');
  const [migrationScale, setMigrationScale] = useState<MigrationScale>('usd');
  const [attempt, setAttempt] = useState(0);

  const [reliability, setReliability] = useState<DeepDiveReliabilityResponse | null>(initialReliability ?? null);
  const [reliabilityLoading, setReliabilityLoading] = useState(!isInjected && canViewAnalytics);
  const [reliabilityError, setReliabilityError] = useState<string | null>(null);

  const [modelDay, setModelDay] = useState<SpendByModelDaySeries | null>(initialSpendByModelDay ?? null);
  const [seriesLoading, setSeriesLoading] = useState(!isInjected && canViewAnalytics);
  const [seriesError, setSeriesError] = useState<string | null>(null);

  const scopeType = scope?.scopeType;
  const scopeId = scope?.scopeId;
  const { range, month, from, to, isCustomRange } = period;
  const ready =
    !isInjected && canViewAnalytics && (scope ? true : Boolean(treeError) && role !== 'bu_admin' && role !== 'team_manager');
  const effortQuery = {
    ...(scopeType && scopeId ? { scopeType, scopeId } : {}),
    ...periodQueryParams(period),
  };

  useEffect(() => {
    if (isInjected || !canViewAnalytics) return;
    if (!scope && !treeError) return;
    if (!scope && (role === 'bu_admin' || role === 'team_manager')) return;

    const controller = new AbortController();
    const query = {
      ...(scopeType && scopeId ? { scopeType, scopeId } : {}),
      ...periodQueryParams({ range, month, from, to, isCustomRange, label: period.label }),
    };

    setReliabilityLoading(true);
    setReliabilityError(null);
    setSeriesLoading(true);
    setSeriesError(null);

    getDeepDiveReliability(query, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setReliability(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setReliabilityError(err instanceof Error ? err.message : 'Model latency could not be loaded.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setReliabilityLoading(false);
      });

    getSeries(['spend_by_model_day'], query, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setModelDay(res.spendByModelDay ?? { days: [], models: [] });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setSeriesError(err instanceof Error ? err.message : 'Daily model spend could not be loaded.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSeriesLoading(false);
      });

    return () => controller.abort();
  }, [
    isInjected,
    canViewAnalytics,
    scope,
    scopeType,
    scopeId,
    treeError,
    role,
    range,
    month,
    from,
    to,
    isCustomRange,
    period.label,
    attempt,
  ]);

  const catalogModelIds = useMemo(() => new Set(models.map((m) => m.modelId)), [models]);
  const handleSelectModel = useCallback(
    (modelId: string) => {
      if (catalogModelIds.has(modelId)) onOpenModel(modelId);
    },
    [catalogModelIds, onOpenModel],
  );

  const latencyItems = useMemo(
    () => buildModelLatencyItems(reliability?.byModel ?? [], metric, modelNames),
    [reliability, metric, modelNames],
  );
  const migration = useMemo(
    () =>
      modelDay
        ? buildModelMigrationSeries(modelDay, modelNames)
        : {
            labels: [],
            titles: [],
            weekly: false,
            series: [],
            topModelName: null,
            topModelSharePct: 0,
            biggestShift: null,
          },
    [modelDay, modelNames],
  );

  const scopeCaption = scope ? `${scope.label} · ${period.label}` : period.label;

  const migrationFinding = useMemo(() => {
    if (migration.biggestShift) {
      const { name, fromPct, toPct } = migration.biggestShift;
      const direction = toPct > fromPct ? 'rose' : 'eased';
      return `**${name}** ${direction} from **${fromPct}%** to **${toPct}%** of spend across this period.`;
    }
    if (migration.topModelName) {
      return `**${migration.topModelName}** accounted for **${Math.round(migration.topModelSharePct)}%** of total model spend.`;
    }
    return null;
  }, [migration]);

  if (!canViewAnalytics) return null;

  return (
    <div className="space-y-[18px]" data-testid="models-deep-dive-section">
      <Grid>
          {/* 1. Response latency & first-response percentile comparison */}
          <Card
            span={5}
            wide
            icon={Timer}
            title="Response time by model"
            finding={!reliabilityError ? describeLatencyComparison(latencyItems, metric) : null}
            info={`Compares typical (median), slowest 5%, and slowest 1% timing across active models for ${scopeCaption}. Switch to First response to inspect streaming startup speed.`}
            testId="model-latency-comparison-card"
            action={
              <Segmented
                label="Latency metric"
                testId="model-latency-metric-toggle"
                value={metric}
                onChange={setMetric}
                options={[
                  { id: 'total', label: 'Total latency' },
                  { id: 'ttft', label: 'First response' },
                ]}
              />
            }
          >
            {reliabilityError ? (
              <LoadError
                what="Response time by model"
                detail={reliabilityError}
                onRetry={() => setAttempt((n) => n + 1)}
              />
            ) : reliabilityLoading && !reliability ? (
              <Skeleton className="h-[276px] w-full" />
            ) : latencyItems.length === 0 ? (
              <EmptyArt
                size="sm"
                title={metric === 'ttft' ? 'No first-response timings recorded' : 'No latency samples in this period'}
                detail={
                  metric === 'ttft'
                    ? 'First-response timing appears once streaming requests complete for this scope.'
                    : 'Model timing bands appear once gateway requests finish.'
                }
              />
            ) : (
              <PercentileBandChart
                mode="horizontal"
                label={metric === 'ttft' ? 'First response time by model' : 'Total response latency by model'}
                testId="model-latency-percentile-chart"
                items={latencyItems}
                format={formatLatencyReadout}
                labels={{ p50: 'Typical', p95: 'Slowest 5%', p99: 'Slowest 1%' }}
                onSelect={handleSelectModel}
              />
            )}
          </Card>

          {/* 2. Cost and speed at each effort level */}
          <ModelEffortCard
            query={effortQuery}
            requestKey={ready ? JSON.stringify(effortQuery) : null}
            names={modelNames}
            scopeCaption={scopeCaption}
            span={7}
            initialData={initialEfforts}
          />

          {/* 3. Multi-model spend migration stacked area chart */}
          <Card
            span={12}
            icon={Layers}
            title="Model spend migration"
            finding={!seriesError ? migrationFinding : null}
            info={`Tracks how spend shifts across models over time for ${scopeCaption}. Switch to % share to spot mix migration independent of total volume, or select any model pill to isolate its curve.`}
            testId="model-spend-migration-card"
            action={
              <Segmented
                label="Spend migration scale"
                testId="model-spend-migration-scale"
                value={migrationScale}
                onChange={setMigrationScale}
                options={[
                  { id: 'usd', label: '$' },
                  { id: 'pct', label: '% share' },
                ]}
              />
            }
          >
            {seriesError ? (
              <LoadError
                what="Model spend migration"
                detail={seriesError}
                onRetry={() => setAttempt((n) => n + 1)}
              />
            ) : seriesLoading && !modelDay ? (
              <Skeleton className="h-[276px] w-full" />
            ) : migration.series.length === 0 ? (
              <EmptyArt
                size="sm"
                title="No daily model spend in this period"
                detail="Spend mix trends appear once requests are logged across days."
              />
            ) : (
              <StackedAreaChart
                label={`Daily spend migration by model for ${scopeCaption}`}
                testId="model-spend-migration-chart"
                height={276}
                x={migration.labels}
                titles={migration.titles}
                series={migration.series}
                normalized={migrationScale === 'pct'}
                formatValue={formatMoney}
                todayIsPartial={endsToday(period) && !migration.weekly}
              />
            )}
          </Card>
        </Grid>
    </div>
  );
}
