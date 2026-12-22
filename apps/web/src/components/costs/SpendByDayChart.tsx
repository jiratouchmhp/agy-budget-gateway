import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  DailyUsagePoint,
  PreviousPeriodDailyPoint,
  TokenCostBreakdown,
} from '@agy/shared';
import { cn } from '../../utils/cn';
import { formatShortDate, formatTokens } from '../../utils/format';
import { EmptyNote } from '../ui/Page';
import {
  formatMoneyAxis,
  formatMoneySummary,
  formatMoneyTable,
} from './costsUtils';

type TrendMetric = 'cost' | 'tokens' | 'requests';

interface SpendByDayChartProps {
  dailySeries: DailyUsagePoint[];
  previousDailySeries?: PreviousPeriodDailyPoint[];
  tokenMix: TokenCostBreakdown;
  periodLabel: string;
}

const CHART_HEIGHT = 220;
const PAD_TOP = 16;
const PAD_RIGHT = 16;
const PAD_BOTTOM = 30;
const PAD_LEFT = 62;

function buildSmoothPath(
  points: ReadonlyArray<{ x: number; y: number }>,
): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    return `M${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  }
  return points.reduce((acc, pt, idx) => {
    if (idx === 0) return `M${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
    const prev = points[idx - 1];
    const midX = (prev.x + pt.x) / 2;
    return `${acc} C${midX.toFixed(1)} ${prev.y.toFixed(1)} ${midX.toFixed(1)} ${pt.y.toFixed(1)} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
  }, '');
}

function niceTicks(maxValue: number): number[] {
  if (maxValue <= 0) return [0, 1];
  const rawStep = maxValue / 3;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;
  const top = Math.ceil(maxValue / step) * step;
  return [0, top / 3, (top * 2) / 3, top];
}

export function SpendByDayChart({
  dailySeries,
  previousDailySeries = [],
  tokenMix,
  periodLabel,
}: SpendByDayChartProps) {
  const [metric, setMetric] = useState<TrendMetric>('cost');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const gradientId = useId().replace(/:/g, '');

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.max(260, Math.floor(el.getBoundingClientRect().width));
      setWidth((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hasData = useMemo(
    () => dailySeries.some((d) => d.totalUsd > 0 || d.requestCount > 0 || d.totalTokens > 0),
    [dailySeries],
  );

  const currentValues = useMemo(
    () =>
      dailySeries.map((d) =>
        metric === 'cost' ? d.totalUsd : metric === 'tokens' ? d.totalTokens : d.requestCount,
      ),
    [dailySeries, metric],
  );

  const previousValues = useMemo(
    () =>
      dailySeries.map((_, idx) => {
        const p = previousDailySeries[idx];
        if (!p) return 0;
        return metric === 'cost'
          ? p.totalUsd
          : metric === 'tokens'
            ? p.totalTokens
            : p.requestCount;
      }),
    [dailySeries, previousDailySeries, metric],
  );

  const hasPrevious = useMemo(
    () => previousValues.some((v) => v > 0),
    [previousValues],
  );

  const plotW = Math.max(120, width - PAD_LEFT - PAD_RIGHT);
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

  const { yTicks, maxDomain, currentPts, previousPts, xTickIndices } = useMemo(() => {
    const rawMax = Math.max(0, ...currentValues, ...(hasPrevious ? previousValues : [0]));
    const ticks = niceTicks(rawMax);
    const domain = Math.max(ticks[ticks.length - 1] ?? 1, 1e-6);

    const xOf = (idx: number) =>
      dailySeries.length <= 1
        ? PAD_LEFT + plotW / 2
        : PAD_LEFT + (idx / (dailySeries.length - 1)) * plotW;
    const yOf = (val: number) =>
      PAD_TOP + plotH - (Math.max(0, val) / domain) * plotH;

    const cPts = currentValues.map((v, i) => ({ x: xOf(i), y: yOf(v) }));
    const pPts = previousValues.map((v, i) => ({ x: xOf(i), y: yOf(v) }));

    const maxTicks = width < 440 ? 4 : width < 720 ? 5 : 7;
    const indices: number[] = [];
    if (dailySeries.length <= maxTicks) {
      for (let i = 0; i < dailySeries.length; i += 1) indices.push(i);
    } else {
      for (let i = 0; i < maxTicks; i += 1) {
        indices.push(Math.round((i * (dailySeries.length - 1)) / (maxTicks - 1)));
      }
    }

    return {
      yTicks: ticks,
      maxDomain: domain,
      currentPts: cPts,
      previousPts: pPts,
      xTickIndices: [...new Set(indices)],
    };
  }, [currentValues, previousValues, hasPrevious, dailySeries.length, plotW, plotH, width]);

  const currentPath = buildSmoothPath(currentPts);
  const previousPath = hasPrevious ? buildSmoothPath(previousPts) : '';
  const areaPath =
    currentPts.length > 1
      ? `${currentPath} L${currentPts[currentPts.length - 1].x.toFixed(1)} ${(PAD_TOP + plotH).toFixed(1)} L${currentPts[0].x.toFixed(1)} ${(PAD_TOP + plotH).toFixed(1)} Z`
      : '';

  const formatTickY = (v: number): string => {
    if (metric === 'cost') return formatMoneyAxis(v);
    if (metric === 'tokens') return v === 0 ? '0' : formatTokens(v);
    if (v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}k`;
    return Math.round(v).toLocaleString('en-US');
  };

  const activeDay = hoverIdx !== null ? dailySeries[hoverIdx] : null;
  const activePrev = hoverIdx !== null ? previousDailySeries[hoverIdx] : null;
  const activePt = hoverIdx !== null ? currentPts[hoverIdx] : null;

  const tokenMixTotal = Math.max(tokenMix.totalUsd, 0);
  const tokenMixDenom = Math.max(tokenMixTotal, 1e-9);
  const tokenSegments = [
    {
      key: 'input',
      label: 'Input',
      usd: tokenMix.inputCostUsd,
      tokens: tokenMix.uncachedInputTokens,
      share: tokenMixTotal > 0 ? (tokenMix.inputCostUsd / tokenMixDenom) * 100 : 0,
      barClass: 'bg-blue-5',
      dotClass: 'bg-blue-5',
    },
    {
      key: 'cached',
      label: 'Cached input',
      usd: tokenMix.cachedInputCostUsd,
      tokens: tokenMix.cachedInputTokens,
      share: tokenMixTotal > 0 ? (tokenMix.cachedInputCostUsd / tokenMixDenom) * 100 : 0,
      barClass: 'bg-blue-2',
      dotClass: 'bg-blue-2',
    },
    {
      key: 'output',
      label: 'Output',
      usd: tokenMix.outputCostUsd,
      tokens: tokenMix.outputTokens,
      share: tokenMixTotal > 0 ? (tokenMix.outputCostUsd / tokenMixDenom) * 100 : 0,
      barClass: 'bg-blue-4',
      dotClass: 'bg-blue-4',
    },
    {
      key: 'thinking',
      label: 'Thinking',
      usd: tokenMix.thinkingCostUsd,
      tokens: tokenMix.thinkingTokens,
      share: tokenMixTotal > 0 ? (tokenMix.thinkingCostUsd / tokenMixDenom) * 100 : 0,
      barClass: 'bg-blue-3',
      dotClass: 'bg-blue-3',
    },
  ];
  const visibleTokenSegments = tokenSegments.filter((s) => s.share > 0);

  return (
    <div className="space-y-6">
      {/* Header + Segmented control */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lead font-semibold text-ink">
            {metric === 'cost'
              ? 'Spend by day'
              : metric === 'tokens'
                ? 'Tokens by day'
                : 'Requests by day'}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-4 text-small text-muted">
            <span>{periodLabel}</span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block h-0.5 w-3.5 rounded bg-blue-4" />
              This period
            </span>
            {hasPrevious ? (
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block w-3.5 border-t-2 border-dashed border-previous"
                />
                Previous period
              </span>
            ) : null}
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Chart metric"
          className="inline-flex rounded-lg bg-well p-0.5 text-small"
        >
          {(
            [
              ['cost', 'Cost'],
              ['tokens', 'Tokens'],
              ['requests', 'Requests'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={metric === id}
              onClick={() => setMetric(id)}
              className={cn(
                'min-h-9 sm:min-h-8 rounded-md px-3 py-1 font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                metric === id
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Responsive SVG chart drawn at exact container width */}
      <div
        ref={containerRef}
        data-testid="costs-daily-chart"
        className="relative w-full select-none"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          if (dailySeries.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = e.clientX - rect.left - PAD_LEFT;
          const ratio = Math.max(0, Math.min(1, relX / Math.max(plotW, 1)));
          const idx = Math.round(ratio * (dailySeries.length - 1));
          setHoverIdx(idx);
        }}
      >
        {!hasData ? (
          <EmptyNote
            title="No usage in this period"
            body="Daily spend, tokens, and request counts appear here once people send requests through the gateway."
          />
        ) : (
          <>
            <svg
              role="img"
              aria-label={`Daily ${metric} chart for ${periodLabel}`}
              width={width}
              height={CHART_HEIGHT}
              viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
              className="block overflow-visible"
            >
              <defs>
                <linearGradient id={`area-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--blue-4)" stopOpacity="0.14" />
                  <stop offset="100%" stopColor="var(--blue-4)" stopOpacity="0" />
                </linearGradient>
              </defs>

              {/* Horizontal gridlines + Y labels (>=12px) */}
              {yTicks.map((tick, idx) => {
                const y = PAD_TOP + plotH - (tick / maxDomain) * plotH;
                return (
                  <g key={`y-${idx}`}>
                    <line
                      x1={PAD_LEFT}
                      x2={width - PAD_RIGHT}
                      y1={y}
                      y2={y}
                      stroke="var(--line)"
                      strokeWidth="1"
                    />
                    <text
                      x={PAD_LEFT - 10}
                      y={y + 4}
                      textAnchor="end"
                      fontSize={12}
                      fill="var(--muted)"
                      className="font-mono-tabular"
                    >
                      {formatTickY(tick)}
                    </text>
                  </g>
                );
              })}

              {/* X-axis date ticks (>=12px) */}
              {xTickIndices.map((idx, pos) => {
                const pt = currentPts[idx];
                const day = dailySeries[idx];
                if (!pt || !day) return null;
                const anchor =
                  pos === 0
                    ? 'start'
                    : pos === xTickIndices.length - 1
                      ? 'end'
                      : 'middle';
                return (
                  <text
                    key={`x-${day.date}`}
                    x={pt.x}
                    y={CHART_HEIGHT - 6}
                    textAnchor={anchor}
                    fontSize={12}
                    fill="var(--muted)"
                  >
                    {formatShortDate(day.date)}
                  </text>
                );
              })}

              {/* Previous period dashed comparison */}
              {previousPath ? (
                <path
                  d={previousPath}
                  fill="none"
                  stroke="var(--previous)"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                />
              ) : null}

              {/* Area fill + main line */}
              {areaPath ? <path d={areaPath} fill={`url(#area-${gradientId})`} /> : null}
              {currentPath ? (
                <path
                  d={currentPath}
                  fill="none"
                  stroke="var(--blue-4)"
                  strokeWidth="2"
                />
              ) : null}

              {/* Single-point fallback dot */}
              {currentPts.length === 1 ? (
                <circle
                  cx={currentPts[0].x}
                  cy={currentPts[0].y}
                  r="4"
                  fill="var(--blue-4)"
                />
              ) : null}

              {/* Hover crosshair and marker */}
              {activePt ? (
                <g>
                  <line
                    x1={activePt.x}
                    x2={activePt.x}
                    y1={PAD_TOP}
                    y2={PAD_TOP + plotH}
                    stroke="var(--line-strong)"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                  <circle
                    cx={activePt.x}
                    cy={activePt.y}
                    r="4.5"
                    fill="var(--blue-4)"
                    stroke="var(--card)"
                    strokeWidth="2"
                  />
                </g>
              ) : null}
            </svg>

            {/* Hover tooltip */}
            {activeDay && activePt ? (
              <div
                style={{
                  left: `${Math.min(Math.max(activePt.x, 120), Math.max(120, width - 120))}px`,
                }}
                className="pointer-events-none absolute top-1 z-20 w-56 -translate-x-1/2 rounded-xl border border-line bg-card px-3 py-2.5 text-small shadow-[var(--shadow-popover)]"
              >
                <p className="font-semibold text-ink">{formatShortDate(activeDay.date)}</p>
                <dl className="mt-1.5 space-y-1 font-mono-tabular text-caption">
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Spend</dt>
                    <dd className="font-semibold text-ink">
                      {formatMoneyTable(activeDay.totalUsd)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Tokens</dt>
                    <dd className="text-ink">{formatTokens(activeDay.totalTokens)}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted">Requests</dt>
                    <dd className="text-ink">
                      {activeDay.requestCount.toLocaleString('en-US')}
                    </dd>
                  </div>
                  {activePrev && (activePrev.totalUsd > 0 || activePrev.requestCount > 0) ? (
                    <div className="flex justify-between gap-4 border-t border-line pt-1 text-muted">
                      <dt>Prior ({formatShortDate(activePrev.date)})</dt>
                      <dd>{formatMoneyTable(activePrev.totalUsd)}</dd>
                    </div>
                  ) : null}
                </dl>
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* Token mix bar (single-hue blue ramp) */}
      <div className="border-t border-line pt-4" data-testid="costs-token-mix">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-small font-semibold text-ink">Token mix</h3>
          <div className="flex flex-wrap items-center gap-3 text-small">
            {tokenMix.cacheHitRatePct > 0 ? (
              <span className="font-mono-tabular text-mid">
                {tokenMix.cacheHitRatePct.toFixed(0)}% cache hit rate
              </span>
            ) : null}
            {tokenMix.cacheSavingsUsd > 0 ? (
              <span className="font-mono-tabular font-medium text-positive">
                Saved {formatMoneySummary(tokenMix.cacheSavingsUsd)} with caching
              </span>
            ) : null}
          </div>
        </div>

        <div
          role="img"
          aria-label="Token cost mix across input, cached input, output, and thinking"
          className="mt-2.5 flex h-2.5 w-full gap-1 overflow-hidden rounded-full bg-well"
        >
          {visibleTokenSegments.length > 0 ? (
            visibleTokenSegments.map((seg) => (
              <span
                key={seg.key}
                title={`${seg.label}: ${formatMoneyTable(seg.usd)} (${seg.share.toFixed(0)}%)`}
                className={cn('h-full min-w-[6px] rounded-full', seg.barClass)}
                style={{ flexGrow: Math.max(seg.share, 2) }}
              />
            ))
          ) : (
            <span className="h-full w-full rounded-full bg-well" />
          )}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
          {tokenSegments.map((seg) => (
            <div key={seg.key} className="min-w-0">
              <div className="flex items-center gap-1.5 text-small text-mid">
                <span aria-hidden="true" className={cn('size-2.5 shrink-0 rounded-[3px]', seg.dotClass)} />
                <span>{seg.label}</span>
              </div>
              <p className="mt-0.5 font-mono-tabular text-body font-semibold text-ink">
                {formatMoneyTable(seg.usd)}
                <span className="ml-1.5 text-caption font-normal text-muted">
                  {seg.share.toFixed(0)}% · {formatTokens(seg.tokens)}
                </span>
              </p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
