import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FinOpsAnomaly, FinOpsEfficiencyResponse, RunawayBurstEvent } from '@agy/shared';
import { Activity, AlertTriangle, ArrowDownRight, Flame, Search } from 'lucide-react';
import { cn } from '../../utils/cn';
import { formatShortDate } from '../../utils/format';
import { formatHumanDateTime, getTodayDateKeyInTz } from '../finops/finopsFormat';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { TrendChart, formatMoney } from '../viz';
import { BASE_LABEL, gutter, yOf } from '../viz/parts';
import { labelTicks, maxOf, minOf, niceScale } from '../viz/scale';
import { axisFor } from '../viz/text';
import { buildSpendTimelineData, type TimelineSpikeDay } from './plan';

const CHART_HEIGHT = 236;
const PLOT_TOP = 12;
const PLOT_RIGHT = 12;

interface PlotGeometry {
  top: number;
  width: number;
  height: number;
  left: number;
  right: number;
}

function spikeToneColor(severity: TimelineSpikeDay['severity']): string {
  if (severity === 'critical') return 'var(--bad-fill)';
  if (severity === 'warning') return 'var(--warn-fill)';
  return 'var(--hot-fill)';
}

function spikeChipTone(severity: TimelineSpikeDay['severity']): 'bad' | 'warn' | 'hot' {
  if (severity === 'critical') return 'bad';
  if (severity === 'warning') return 'warn';
  return 'hot';
}

function spikeLabel(spike: TimelineSpikeDay): string {
  if (spike.primaryAnomaly) {
    const mult =
      spike.primaryAnomaly.baselineUsd > 0
        ? ` (${(spike.primaryAnomaly.observedUsd / spike.primaryAnomaly.baselineUsd).toFixed(1)}×)`
        : '';
    return spike.severity === 'critical' ? `Critical spike${mult}` : `Warning spike${mult}`;
  }
  if (spike.primaryBurst) {
    return `Burst · ${formatMoney(spike.primaryBurst.spendUsd)}/hr`;
  }
  return 'Spike';
}

/**
 * Daily spend timeline overlaid with clickable anomaly and hourly-burst spike markers.
 * Clicking a spike highlights/scrolls to the matching anomaly or opens TraceWaterfallDrawer.
 */
export function AnomalySpendTimelineCard({
  efficiency,
  anomalies = [],
  onSelectAnomaly,
  onSelectBurst,
}: {
  efficiency: FinOpsEfficiencyResponse;
  anomalies?: readonly FinOpsAnomaly[];
  onSelectAnomaly?: (anomaly: FinOpsAnomaly) => void;
  onSelectBurst?: (burst: RunawayBurstEvent) => void;
}) {
  const { unitEconomicsDaily: daily, runawayBursts: bursts, timezone } = efficiency;
  const wrapRef = useRef<HTMLDivElement>(null);
  const [geom, setGeom] = useState<PlotGeometry | null>(null);
  const [activeDate, setActiveDate] = useState<string | null>(null);
  const [traceId, setTraceId] = useState<string | null>(null);

  const { spendValues, rollingBaseline, spikeDays } = useMemo(
    () => buildSpendTimelineData(daily, anomalies, bursts, timezone),
    [daily, anomalies, bursts, timezone],
  );

  const defaultSpike = useMemo<TimelineSpikeDay | null>(() => {
    if (spikeDays.length === 0) return null;
    const rank = (s: TimelineSpikeDay['severity']) => (s === 'critical' ? 3 : s === 'warning' ? 2 : 1);
    return [...spikeDays].sort(
      (a, b) => rank(b.severity) - rank(a.severity) || b.dailySpendUsd - a.dailySpendUsd,
    )[0];
  }, [spikeDays]);

  const activeSpike = useMemo(
    () => spikeDays.find((s) => s.date === activeDate) ?? defaultSpike,
    [spikeDays, activeDate, defaultSpike],
  );

  const hasBaseline = daily.length >= 3 && rollingBaseline.some((v) => v !== null);
  const xLabels = useMemo(() => daily.map((d) => formatShortDate(d.date)), [daily]);
  const last = daily[daily.length - 1];

  const scaleInfo = useMemo(() => {
    const n = daily.length;
    if (n === 0) return null;
    const all: Array<number | null> = hasBaseline
      ? [...spendValues, ...rollingBaseline]
      : [...spendValues];
    const axis = axisFor(undefined, all);
    const high = maxOf(all) * 1.04;
    const scale = niceScale(minOf(all), high, { ...axis.nice, count: CHART_HEIGHT < 140 ? 3 : 4 });
    const ticks = labelTicks(scale, axis.write);
    return { scale, computedLeft: gutter(ticks) };
  }, [daily.length, hasBaseline, spendValues, rollingBaseline]);

  // Measure the live TrendChart SVG plot box so clickable spike markers land directly on the spend curve.
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !scaleInfo || spikeDays.length === 0) {
      setGeom(null);
      return;
    }

    const measure = () => {
      const svgs = Array.from(
        wrap.querySelectorAll<SVGSVGElement>('[data-viz="TrendChart"] svg[viewBox]'),
      );
      const svg = svgs.find((el) => {
        if (el.closest('button')) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 100 && rect.height > 100;
      });
      const plot = svg?.parentElement;
      if (!svg || !plot) {
        setGeom(null);
        return;
      }
      const wrapRect = wrap.getBoundingClientRect();
      const plotRect = plot.getBoundingClientRect();
      const width = Math.floor(plot.clientWidth);
      const height = Math.floor(plot.clientHeight) || CHART_HEIGHT;
      if (width <= 100 || height <= 100) {
        setGeom(null);
        return;
      }
      const zeroLine = svg.querySelector('line.stroke-line-strong');
      const x1 = zeroLine ? Number(zeroLine.getAttribute('x1')) : NaN;
      const x2 = zeroLine ? Number(zeroLine.getAttribute('x2')) : NaN;
      const left = Number.isFinite(x1) ? x1 : scaleInfo.computedLeft;
      const right = Number.isFinite(x2) ? x2 : width - PLOT_RIGHT;
      setGeom({
        top: plotRect.top - wrapRect.top,
        width,
        height,
        left,
        right,
      });
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    const mo = new MutationObserver(measure);
    mo.observe(wrap, { childList: true, subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [scaleInfo, spikeDays.length, daily.length]);

  const pinCoords = useMemo(() => {
    if (!geom || !scaleInfo || daily.length === 0) return [];
    const n = daily.length;
    const bottom = geom.height - BASE_LABEL;
    const at = (i: number) =>
      n === 1 ? (geom.left + geom.right) / 2 : geom.left + ((geom.right - geom.left) * i) / (n - 1);
    const y = yOf(scaleInfo.scale, PLOT_TOP, bottom);
    return spikeDays.map((spike) => ({
      spike,
      cx: at(spike.dayIndex),
      cy: y(spike.dailySpendUsd),
    }));
  }, [geom, scaleInfo, daily.length, spikeDays]);

  const anomalySpikeCount = spikeDays.reduce((s, d) => s + d.anomalies.length, 0);
  const burstSpikeCount = spikeDays.reduce((s, d) => s + d.bursts.length, 0);

  const highestTone: 'bad' | 'warn' | 'hot' | 'good' = spikeDays.some((s) => s.severity === 'critical')
    ? 'bad'
    : spikeDays.some((s) => s.severity === 'warning')
      ? 'warn'
      : spikeDays.length > 0
        ? 'hot'
        : 'good';

  const findingText =
    spikeDays.length > 0
      ? `**${spikeDays.length} flagged ${spikeDays.length === 1 ? 'day' : 'days'}** (${[
          anomalySpikeCount > 0
            ? `${anomalySpikeCount} ${anomalySpikeCount === 1 ? 'anomaly' : 'anomalies'}`
            : null,
          burstSpikeCount > 0
            ? `${burstSpikeCount} hourly ${burstSpikeCount === 1 ? 'burst' : 'bursts'}`
            : null,
        ]
          .filter(Boolean)
          .join(', ')}) — select any marker to inspect.`
      : 'Daily spend stayed within normal range across this period.';

  function handleSpikeClick(spike: TimelineSpikeDay) {
    setActiveDate(spike.date);
    if (spike.primaryAnomaly) {
      onSelectAnomaly?.(spike.primaryAnomaly);
      return;
    }
    if (spike.sampleTraceId) {
      if (spike.primaryBurst) onSelectBurst?.(spike.primaryBurst);
      setTraceId(spike.sampleTraceId);
      return;
    }
    if (spike.primaryBurst) {
      onSelectBurst?.(spike.primaryBurst);
    }
  }

  return (
    <Card
      span={12}
      wide
      icon={spikeDays.length > 0 ? AlertTriangle : Activity}
      tone={highestTone}
      title="Daily spend and anomaly timeline"
      finding={findingText}
      info="Daily spend plotted against its trailing 7-day baseline. Colored markers highlight days with detected spend anomalies or hourly spend bursts; select a marker to inspect the event below or open its request trace."
      action={
        spikeDays.length > 0 ? (
          <Chip tone={highestTone}>
            {spikeDays.length} {spikeDays.length === 1 ? 'spike day' : 'spike days'}
          </Chip>
        ) : (
          <Chip tone="good">Steady</Chip>
        )
      }
      testId="savings-anomaly-timeline"
    >
      <div ref={wrapRef} className="relative">
        <TrendChart
          label="Daily spend with anomaly and burst spike markers"
          height={CHART_HEIGHT}
          x={xLabels}
          series={[
            { id: 'spend', label: 'Daily spend', values: spendValues, color: 'var(--viz-1)' },
            ...(hasBaseline
              ? [
                  {
                    id: 'baseline',
                    label: '7-day baseline',
                    values: rollingBaseline,
                    color: 'var(--subtle)',
                    dashed: true,
                  },
                ]
              : []),
          ]}
          todayIsPartial={last?.date === getTodayDateKeyInTz(timezone)}
          marker={
            activeSpike
              ? {
                  index: activeSpike.dayIndex,
                  label: `${formatShortDate(activeSpike.date)} · ${spikeLabel(activeSpike)}`,
                }
              : undefined
          }
          header={
            <Legend
              items={[
                { label: 'Daily spend', color: 'var(--viz-1)' },
                ...(hasBaseline ? [{ label: '7-day baseline', color: 'var(--subtle)' }] : []),
                ...(spikeDays.some((s) => s.severity === 'critical')
                  ? [{ label: 'Critical anomaly', color: 'var(--bad-fill)' }]
                  : []),
                ...(spikeDays.some((s) => s.severity === 'warning')
                  ? [{ label: 'Warning anomaly', color: 'var(--warn-fill)' }]
                  : []),
                ...(burstSpikeCount > 0 ? [{ label: 'Hourly burst', color: 'var(--hot-fill)' }] : []),
              ]}
            />
          }
          table={{
            columns: [
              { label: 'Day', align: 'left' },
              { label: 'Daily spend', align: 'right' },
              ...(hasBaseline ? [{ label: '7-day baseline', align: 'right' as const }] : []),
              { label: 'Flags', align: 'left' },
            ],
            rows: daily.map((d, i) => {
              const flag = spikeDays.find((s) => s.dayIndex === i);
              const flagSummary = flag
                ? [
                    flag.anomalies.length > 0
                      ? `${flag.anomalies.length} ${flag.anomalies.length === 1 ? 'anomaly' : 'anomalies'}`
                      : null,
                    flag.bursts.length > 0
                      ? `${flag.bursts.length} ${flag.bursts.length === 1 ? 'burst' : 'bursts'}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(', ')
                : '—';
              return [
                formatShortDate(d.date),
                formatMoney(spendValues[i]),
                ...(hasBaseline
                  ? [rollingBaseline[i] !== null ? formatMoney(rollingBaseline[i]!) : '—']
                  : []),
                flagSummary,
              ];
            }),
          }}
        />

        {/* Interactive anomaly & burst spike markers aligned directly on the TrendChart spend curve */}
        {geom && pinCoords.length > 0 ? (
          <div
            aria-label="Flagged spend spike markers"
            className="pointer-events-none absolute inset-x-0"
            style={{ top: geom.top, height: geom.height }}
          >
            {pinCoords.map(({ spike, cx, cy }) => {
              const isSelected = activeSpike?.date === spike.date;
              const fill = spikeToneColor(spike.severity);
              const detailText = spike.primaryAnomaly
                ? `${spike.primaryAnomaly.scopeName} (${formatMoney(spike.primaryAnomaly.observedUsd)})`
                : spike.primaryBurst
                  ? `${spike.primaryBurst.displayName} (${formatMoney(spike.primaryBurst.spendUsd)}/hr)`
                  : formatMoney(spike.dailySpendUsd);
              return (
                <button
                  key={spike.date}
                  type="button"
                  data-testid={`timeline-spike-marker-${spike.date}`}
                  aria-pressed={isSelected}
                  aria-label={`${formatShortDate(spike.date)}: ${formatMoney(spike.dailySpendUsd)} daily spend, ${detailText}. Click to inspect.`}
                  title={`${formatShortDate(spike.date)} · ${spikeLabel(spike)} · ${detailText}`}
                  onClick={() => handleSpikeClick(spike)}
                  style={{
                    left: `${cx}px`,
                    top: `${cy}px`,
                  }}
                  className={cn(
                    'pointer-events-auto absolute grid size-6 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full transition-transform duration-150 hover:scale-125 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-plot',
                    isSelected && 'scale-110',
                  )}
                >
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: fill }}
                    className={cn(
                      'block rounded-full ring-2 ring-card shadow-sm',
                      isSelected ? 'size-3.5 ring-offset-1 ring-offset-plot' : 'size-2.5',
                      spike.severity === 'critical' && 'viz-pulse',
                    )}
                  />
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Clickable spike summary strip with jump-to-anomaly & direct trace waterfall inspection */}
      {spikeDays.length > 0 ? (
        <div className="mt-3.5 border-t border-line pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {spikeDays.slice(-6).reverse().map((spike) => {
              const isSelected = activeSpike?.date === spike.date;
              return (
                <div
                  key={spike.date}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-xl border px-2 py-1 text-caption transition-colors',
                    isSelected
                      ? 'border-accent-border bg-accent-subtle text-ink'
                      : 'border-line bg-well/50 text-mid hover:border-line-strong hover:bg-well',
                  )}
                >
                  <button
                    type="button"
                    data-testid={`timeline-spike-chip-${spike.date}`}
                    onClick={() => handleSpikeClick(spike)}
                    className="inline-flex items-center gap-1.5 rounded-lg px-1 py-0.5 text-left focus-visible:outline-2 focus-visible:outline-plot"
                  >
                    <span
                      aria-hidden="true"
                      style={{ backgroundColor: spikeToneColor(spike.severity) }}
                      className="size-2 shrink-0 rounded-full"
                    />
                    <span className="font-medium text-ink">{formatShortDate(spike.date)}</span>
                    <span className="font-mono-tabular font-semibold text-secondary-ink">
                      {formatMoney(spike.dailySpendUsd)}
                    </span>
                    <Chip tone={spikeChipTone(spike.severity)}>
                      {spikeLabel(spike)}
                    </Chip>
                  </button>
                  {spike.sampleTraceId ? (
                    <button
                      type="button"
                      data-testid={`timeline-spike-trace-${spike.date}`}
                      onClick={() => setTraceId(spike.sampleTraceId)}
                      title="Open request trace waterfall"
                      className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2 py-0.5 text-caption font-medium text-plot transition-colors hover:border-line-strong hover:bg-well"
                    >
                      <Search className="size-3" strokeWidth={1.75} aria-hidden="true" />
                      View trace
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>

          {activeSpike ? (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-well/60 px-3 py-2 text-small">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-mid">
                {activeSpike.primaryAnomaly ? (
                  <>
                    <AlertTriangle className="size-3.5 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
                    <span className="font-semibold text-ink">{activeSpike.primaryAnomaly.scopeName}</span>
                    <span>
                      spent <strong className="font-mono-tabular text-ink">{formatMoney(activeSpike.primaryAnomaly.observedUsd)}</strong>
                      {activeSpike.primaryAnomaly.baselineUsd > 0
                        ? ` vs. ${formatMoney(activeSpike.primaryAnomaly.baselineUsd)} baseline`
                        : ''}
                    </span>
                  </>
                ) : activeSpike.primaryBurst ? (
                  <>
                    <Flame className="size-3.5 shrink-0 text-hot" strokeWidth={1.75} aria-hidden="true" />
                    <span className="font-semibold text-ink">{activeSpike.primaryBurst.displayName}</span>
                    <span>
                      spent <strong className="font-mono-tabular text-ink">{formatMoney(activeSpike.primaryBurst.spendUsd)}</strong> in 1h ({formatHumanDateTime(activeSpike.primaryBurst.hourIso, timezone)})
                    </span>
                  </>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {activeSpike.primaryAnomaly ? (
                  <button
                    type="button"
                    onClick={() => onSelectAnomaly?.(activeSpike.primaryAnomaly!)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <ArrowDownRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Highlight anomaly
                  </button>
                ) : null}
                {activeSpike.primaryBurst ? (
                  <button
                    type="button"
                    onClick={() => onSelectBurst?.(activeSpike.primaryBurst!)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    <ArrowDownRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Show burst
                  </button>
                ) : null}
                {activeSpike.sampleTraceId ? (
                  <button
                    type="button"
                    onClick={() => setTraceId(activeSpike.sampleTraceId)}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    View trace
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <TraceWaterfallDrawer traceId={traceId} onClose={() => setTraceId(null)} />
    </Card>
  );
}
