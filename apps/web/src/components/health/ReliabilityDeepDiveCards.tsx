import { useMemo, useState } from 'react';
import {
  formatMs,
  type DeepDiveReliabilityResponse,
  type SloDailyPoint,
} from '@agy/shared';
import { Activity, ShieldCheck } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatPercent, formatShortDate } from '../../utils/format';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { Tone } from '../ui/tones';
import {
  PercentileBandChart,
  StackedAreaChart,
  TrendChart,
  formatCount,
  type PercentileTimeseriesPoint,
  type StackedAreaSeries,
} from '../viz';

export type LatencyChartMode = 'stack' | 'percentiles';

export interface GatewayLatencyDecomposition {
  labels: string[];
  titles: string[];
  stackSeries: StackedAreaSeries[];
  percentilePoints: PercentileTimeseriesPoint[];
  hasStackData: boolean;
  hasPercentileData: boolean;
}

/** Formats high-precision availability percentages without rounding failures away to 100%. */
export function formatAvailabilityPct(pct: number): string {
  if (!Number.isFinite(pct)) return '—';
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped >= 100) return '100%';
  if (clamped >= 99.9) return `${clamped.toFixed(2)}%`;
  if (clamped >= 99) return `${clamped.toFixed(2)}%`;
  return `${clamped.toFixed(1)}%`;
}

/** Classifies error budget remaining percentage into semantic status tones. */
export function errorBudgetTone(remainingPct: number): Tone {
  if (remainingPct >= 50) return 'good';
  if (remainingPct >= 20) return 'warn';
  return 'bad';
}

/**
 * Decomposes daily gateway latency into non-negative stacked layers:
 * budget check + prompt protection + first response + upstream generation,
 * alongside typical / slowest 5% / slowest 1% percentile bands.
 */
export function decomposeGatewayLatencyStack(
  sloDaily: readonly SloDailyPoint[],
): GatewayLatencyDecomposition {
  const labels = sloDaily.map((d) => formatShortDate(d.date));
  const titles = sloDaily.map((d) => formatShortDate(d.date));

  const budgetValues: number[] = [];
  const armorValues: number[] = [];
  const ttftValues: number[] = [];
  const upstreamValues: number[] = [];

  let hasStackData = false;
  let hasPercentileData = false;

  const percentilePoints: PercentileTimeseriesPoint[] = sloDaily.map((d, i) => {
    const budgetMs = Math.max(0, d.avgBudgetCheckMs ?? 0);
    const armorMs = Math.max(0, d.avgModelArmorMs ?? 0);
    const totalTypicalMs = Math.max(0, d.p50LatencyMs ?? 0);
    const rawTtftMs = Math.max(0, d.p50TtftMs ?? 0);

    // Keep first-response layer bounded inside total typical latency so the stack equals total response time.
    const remainingAfterChecks = Math.max(0, totalTypicalMs - budgetMs - armorMs);
    const ttftLayerMs = totalTypicalMs > 0 ? Math.min(rawTtftMs, remainingAfterChecks) : rawTtftMs;
    const upstreamLayerMs = Math.max(0, remainingAfterChecks - ttftLayerMs);

    budgetValues.push(budgetMs);
    armorValues.push(armorMs);
    ttftValues.push(ttftLayerMs);
    upstreamValues.push(upstreamLayerMs);

    if (budgetMs > 0 || armorMs > 0 || ttftLayerMs > 0 || upstreamLayerMs > 0) {
      hasStackData = true;
    }
    if (d.p50LatencyMs !== null || d.p95LatencyMs !== null || d.p99LatencyMs !== null) {
      hasPercentileData = true;
    }

    return {
      label: labels[i],
      p50: d.p50LatencyMs,
      p95: d.p95LatencyMs,
      p99: d.p99LatencyMs,
    };
  });

  const stackSeries: StackedAreaSeries[] = [
    { id: 'budget_check', label: 'Budget check', values: budgetValues, color: 'var(--viz-2)' },
    { id: 'model_armor', label: 'Prompt protection', values: armorValues, color: 'var(--viz-3)' },
    { id: 'first_response', label: 'First response', values: ttftValues, color: 'var(--heat-3)' },
    { id: 'upstream', label: 'Upstream generation', values: upstreamValues, color: 'var(--viz-1)' },
  ].filter((s) => s.values.some((v) => v > 0));

  return {
    labels,
    titles,
    stackSeries,
    percentilePoints,
    hasStackData,
    hasPercentileData,
  };
}

/** Daily availability percentage against the 99.9% target, error-budget remaining badge, and daily uptime strip. */
export function AvailabilityBudgetCard({
  reliability,
  loading,
  error,
  onRetry,
  windowLabel,
  where,
}: {
  reliability: DeepDiveReliabilityResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  windowLabel: string;
  where: string;
}) {
  const targetPct = reliability?.sloTargetPct ?? 99.9;
  const daily = reliability?.sloDaily ?? [];
  const summary = reliability?.summary ?? null;
  const activeDays = daily.filter((d) => d.totalRequests > 0);
  const daysMeetingTarget = activeDays.filter((d) => d.availabilityPct >= targetPct).length;

  const budgetRemaining = summary
    ? Math.max(0, Math.min(100, summary.errorBudgetRemainingPct))
    : null;
  const budgetTone: Tone = budgetRemaining !== null ? errorBudgetTone(budgetRemaining) : 'plain';

  const finding = useMemo(() => {
    if (!summary || summary.totalRequests === 0) return null;
    const avail = formatAvailabilityPct(summary.availabilityPct);
    if (summary.error5xxCount === 0) {
      return `**${avail}** availability across **${formatCount(summary.totalRequests)}** requests (${windowLabel}) with zero server errors.`;
    }
    if (summary.availabilityPct >= targetPct) {
      return `**${avail}** availability meets the **${targetPct.toFixed(1)}%** target with **${formatPercent(budgetRemaining ?? 0, 1)}** error budget remaining.`;
    }
    return `**${avail}** availability is below the **${targetPct.toFixed(1)}%** target (**${formatCount(summary.error5xxCount)}** server errors).`;
  }, [summary, targetPct, budgetRemaining, windowLabel]);

  const xLabels = useMemo(() => daily.map((d) => formatShortDate(d.date)), [daily]);
  const availabilityValues = useMemo(
    () => daily.map((d) => (d.totalRequests > 0 ? d.availabilityPct : null)),
    [daily],
  );

  return (
    <Card
      span={6}
      wide
      icon={ShieldCheck}
      tone={summary && summary.totalRequests > 0 ? budgetTone : 'blue'}
      title={`Availability & error budget${where}`}
      finding={!error ? finding : null}
      info={`Daily successful-request share compared against the ${targetPct.toFixed(1)}% availability target over ${windowLabel}. Only server errors consume error budget.`}
      testId="health-availability-budget-card"
      action={
        summary && summary.totalRequests > 0 && budgetRemaining !== null ? (
          <span data-testid="health-error-budget-badge">
            <Chip tone={budgetTone}>
              {budgetRemaining <= 0
                ? 'Error budget exhausted'
                : `Error budget: ${formatPercent(budgetRemaining, 1)} remaining`}
            </Chip>
          </span>
        ) : undefined
      }
    >
      {error ? (
        <LoadError what="Availability target" detail={error} onRetry={onRetry} />
      ) : loading && !reliability ? (
        <Skeleton className="h-[296px] w-full" />
      ) : !summary || summary.totalRequests === 0 || daily.length === 0 ? (
        <EmptyArt
          size="sm"
          title={`No traffic recorded in ${windowLabel}`}
          detail="Daily availability, target compliance, and error-budget burn appear once gateway traffic arrives."
        />
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-line bg-paper px-3 py-2">
              <dt className="text-caption text-muted">Availability</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {formatAvailabilityPct(summary.availabilityPct)}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-paper px-3 py-2">
              <dt className="text-caption text-muted">Availability target</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {targetPct.toFixed(1)}%
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-paper px-3 py-2">
              <dt className="text-caption text-muted">Server errors</dt>
              <dd
                className={cn(
                  'mt-0.5 font-mono-tabular text-lead font-semibold',
                  summary.error5xxCount > 0 ? 'text-bad' : 'text-good',
                )}
              >
                {formatCount(summary.error5xxCount)}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-paper px-3 py-2">
              <dt className="text-caption text-muted">Requests</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {formatCount(summary.totalRequests)}
              </dd>
            </div>
          </dl>

          <TrendChart
            label="Daily availability against target"
            testId="health-availability-trend-chart"
            height={186}
            x={xLabels}
            max={100}
            format={formatAvailabilityPct}
            tickFormat={(v) => `${Math.round(v)}%`}
            target={{ value: targetPct, label: `${targetPct.toFixed(1)}% target` }}
            series={[
              {
                id: 'availability',
                label: 'Availability',
                values: availabilityValues,
                color: 'var(--viz-1)',
              },
            ]}
            table={{
              columns: ['Day', 'Availability', 'Requests', 'Server errors'],
              rows: daily.map((d) => [
                formatShortDate(d.date),
                d.totalRequests > 0 ? formatAvailabilityPct(d.availabilityPct) : 'No traffic',
                formatCount(d.totalRequests),
                formatCount(d.serverErrorCount),
              ]),
            }}
          />

          {/* Daily uptime strip */}
          <div className="space-y-1.5" data-testid="health-uptime-strip">
            <div className="flex items-center justify-between gap-2 text-caption text-muted">
              <span>Daily uptime strip</span>
              <span className="font-mono-tabular text-ink">
                {daysMeetingTarget} of {activeDays.length} active {activeDays.length === 1 ? 'day' : 'days'} met target
              </span>
            </div>
            <div
              role="list"
              aria-label="Daily target compliance strip"
              className="flex h-6 w-full items-stretch gap-1"
            >
              {daily.map((day) => {
                const bg =
                  day.totalRequests === 0
                    ? 'var(--well)'
                    : day.availabilityPct >= targetPct
                      ? 'var(--good-fill)'
                      : day.availabilityPct >= targetPct - 1
                        ? 'var(--warn-fill)'
                        : 'var(--bad-fill)';
                const statusWord =
                  day.totalRequests === 0
                    ? 'No traffic'
                    : day.availabilityPct >= targetPct
                      ? 'Met target'
                      : 'Below target';
                const tooltip = `${formatShortDate(day.date)}: ${
                  day.totalRequests > 0 ? formatAvailabilityPct(day.availabilityPct) : 'No traffic'
                } (${formatCount(day.totalRequests)} requests, ${formatCount(day.serverErrorCount)} server errors)`;
                return (
                  <span
                    key={day.date}
                    role="listitem"
                    title={tooltip}
                    aria-label={`${tooltip} — ${statusWord}`}
                    style={{ backgroundColor: bg }}
                    className="flex-1 rounded-[4px] transition-opacity hover:opacity-80"
                  />
                );
              })}
            </div>
            {daily.length > 1 ? (
              <div className="flex items-center justify-between text-caption text-muted">
                <span>{formatShortDate(daily[0].date)}</span>
                <span>{formatShortDate(daily[daily.length - 1].date)}</span>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </Card>
  );
}

/**
 * Gateway latency over time: stacked check/first-response/upstream decomposition
 * with an inline toggle to view Typical / Slowest 5% / Slowest 1% percentile bands.
 */
export function GatewayLatencyStackCard({
  reliability,
  loading,
  error,
  onRetry,
  windowLabel,
  where,
}: {
  reliability: DeepDiveReliabilityResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  windowLabel: string;
  where: string;
}) {
  const [mode, setMode] = useState<LatencyChartMode>('stack');
  const daily = reliability?.sloDaily ?? [];
  const summary = reliability?.summary ?? null;

  const decomposed = useMemo(() => decomposeGatewayLatencyStack(daily), [daily]);
  const effectiveMode: LatencyChartMode =
    mode === 'stack' && !decomposed.hasStackData && decomposed.hasPercentileData
      ? 'percentiles'
      : mode;

  const finding = useMemo(() => {
    if (!summary) return null;
    const checksMs = (summary.avgBudgetCheckMs ?? 0) + (summary.avgModelArmorMs ?? 0);
    if (effectiveMode === 'percentiles') {
      if (summary.p50LatencyMs === null && summary.p95LatencyMs === null) return null;
      const parts = [
        summary.p50LatencyMs !== null ? `**${formatMs(summary.p50LatencyMs)}** typical` : null,
        summary.p95LatencyMs !== null ? `**${formatMs(summary.p95LatencyMs)}** slowest 5%` : null,
        summary.p99LatencyMs !== null ? `**${formatMs(summary.p99LatencyMs)}** slowest 1%` : null,
      ].filter(Boolean);
      return `${parts.join(', ')} over ${windowLabel}.`;
    }
    if (checksMs > 0 && summary.p50LatencyMs !== null) {
      return `Gateway checks add **${formatMs(checksMs)}**; typical full response is **${formatMs(summary.p50LatencyMs)}**.`;
    }
    if (summary.p50LatencyMs !== null) {
      return `Typical full response is **${formatMs(summary.p50LatencyMs)}** over ${windowLabel}.`;
    }
    return null;
  }, [summary, effectiveMode, windowLabel]);

  return (
    <Card
      span={6}
      wide
      icon={Activity}
      title={`Gateway latency${where}`}
      finding={!error ? finding : null}
      info={`Breaks typical request duration into budget check, prompt protection, first response, and upstream generation over ${windowLabel}. Switch to Response spread to inspect typical, slowest 5%, and slowest 1% tails.`}
      testId="health-latency-stack-card"
      className="sm:[&>div:first-child]:flex-nowrap sm:[&>div:first-child>div:first-child]:basis-0 sm:[&>div:first-child>div:last-child]:shrink-0"
      action={
        <Segmented
          label="Gateway latency view"
          testId="health-latency-mode-toggle"
          value={effectiveMode}
          onChange={setMode}
          className="[&_button]:px-2.5"
          options={[
            { id: 'stack', label: 'Latency stack' },
            { id: 'percentiles', label: 'Response spread' },
          ]}
        />
      }
    >
      {error ? (
        <LoadError what="Gateway latency stack" detail={error} onRetry={onRetry} />
      ) : loading && !reliability ? (
        <Skeleton className="h-[296px] w-full" />
      ) : !decomposed.hasStackData && !decomposed.hasPercentileData ? (
        <EmptyArt
          size="sm"
          title={`No latency samples in ${windowLabel}`}
          detail="Check overhead, first-response timing, and percentile bands appear once model calls complete."
        />
      ) : (
        <div className="space-y-3.5">
          {summary ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-line bg-paper px-3 py-2 text-caption text-mid">
              {summary.avgBudgetCheckMs !== null ? (
                <span>
                  Budget check{' '}
                  <strong className="font-mono-tabular font-semibold text-ink">
                    {formatMs(summary.avgBudgetCheckMs)}
                  </strong>
                </span>
              ) : null}
              {summary.avgModelArmorMs !== null ? (
                <span>
                  Prompt protection{' '}
                  <strong className="font-mono-tabular font-semibold text-ink">
                    {formatMs(summary.avgModelArmorMs)}
                  </strong>
                </span>
              ) : null}
              {summary.p50TtftMs !== null ? (
                <span>
                  First response{' '}
                  <strong className="font-mono-tabular font-semibold text-ink">
                    {formatMs(summary.p50TtftMs)}
                  </strong>
                </span>
              ) : null}
              {summary.p99LatencyMs !== null ? (
                <span className="ml-auto">
                  Slowest 1%{' '}
                  <strong className="font-mono-tabular font-semibold text-secondary-ink">
                    {formatMs(summary.p99LatencyMs)}
                  </strong>
                </span>
              ) : null}
            </div>
          ) : null}

          {effectiveMode === 'stack' ? (
            <StackedAreaChart
              label="Gateway latency components over time"
              testId="health-latency-stacked-chart"
              height={230}
              x={decomposed.labels}
              titles={decomposed.titles}
              series={decomposed.stackSeries}
              formatValue={formatMs}
            />
          ) : (
            <PercentileBandChart
              mode="timeseries"
              label="Response latency spread over time"
              testId="health-latency-percentile-chart"
              height={230}
              points={decomposed.percentilePoints}
              format={formatMs}
              labels={{ p50: 'Typical', p95: 'Slowest 5%', p99: 'Slowest 1%' }}
            />
          )}
        </div>
      )}
    </Card>
  );
}
