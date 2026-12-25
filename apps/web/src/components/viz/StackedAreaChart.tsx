import { useId, useMemo, useState } from 'react';
import { cn } from '../../utils/cn';
import { NEUTRAL_COLOR, SERIES_COLORS } from '../ui/colors';
import { trimRows } from './HoverCard';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizDrawing, type VizValueProps } from './VizFrame';
import { BASE_LABEL, Dot, XLabels, YAxis, delay, gutter, stagger, svgId, yOf } from './parts';
import { clamp, labelTicks, maxOf, niceScale, safe, smoothPath, total, type Pt } from './scale';
import { axisFor, money, percent, spacedLabels, type Format } from './text';

export interface StackedAreaSeries {
  id: string;
  label: string;
  values: readonly number[];
  color?: string;
}

export interface StackedAreaChartProps extends VizValueProps {
  x: readonly string[];
  series: readonly StackedAreaSeries[];
  /** Normalize each x-slice to 100% share mode. */
  normalized?: boolean;
  /** Alias for `format` to format series values and totals. */
  formatValue?: Format;
  /** Clickable legend pills that solo/unsolo a single series (default true). */
  interactiveLegend?: boolean;
  /** Longer hover titles, one per x entry. */
  titles?: readonly string[];
  /** Highlight the final entry as an in-progress day. */
  todayIsPartial?: boolean;
}

const TOP = 12;
const RIGHT = 12;

function seriesColor(series: StackedAreaSeries, index: number): string {
  if (series.color) return series.color;
  return SERIES_COLORS[index] ?? (index < SERIES_COLORS.length ? SERIES_COLORS[index] : NEUTRAL_COLOR);
}

/** Pure geometry builder for StackedAreaChart (exported for unit tests). */
export function buildStackedAreaDrawing(
  width: number,
  height: number,
  {
    uid,
    x,
    series,
    normalized = false,
    format,
    tickFormat,
    titles,
    todayIsPartial,
  }: {
    uid: string;
    x: readonly string[];
    series: readonly (StackedAreaSeries & { resolvedColor: string })[];
    normalized?: boolean;
    format?: Format;
    tickFormat?: Format;
    titles?: readonly string[];
    todayIsPartial?: boolean;
  },
): VizDrawing {
  const n = x.length;
  const show = format ?? money;

  // Compute raw totals per x index (non-negative clamped for stacking)
  const rawTotals = x.map((_, i) =>
    series.reduce((sum, s) => sum + Math.max(0, safe(s.values[i])), 0),
  );

  // Build stacked cumulative bands [bottom, top] for each series
  const layers = series.map((s) => ({
    ...s,
    raw: x.map((_, i) => Math.max(0, safe(s.values[i]))),
    base: new Array<number>(n).fill(0),
    top: new Array<number>(n).fill(0),
    share: new Array<number>(n).fill(0),
  }));

  for (let i = 0; i < n; i++) {
    let acc = 0;
    const colTotal = rawTotals[i];
    for (const layer of layers) {
      const val = layer.raw[i];
      const pct = colTotal > 0 ? (100 * val) / colTotal : 0;
      layer.share[i] = pct;
      const plotted = normalized ? pct : val;
      layer.base[i] = acc;
      acc += plotted;
      layer.top[i] = acc;
    }
  }

  const maxStacked = normalized ? 100 : maxOf(rawTotals) * 1.04;
  const axis = normalized
    ? { nice: { count: height < 150 ? 3 : 4 }, write: (v: number) => percent(v) }
    : axisFor(format, rawTotals, tickFormat);
  const scale = normalized
    ? { min: 0, max: 100, step: 25, ticks: height < 150 ? [0, 50, 100] : [0, 25, 50, 75, 100] }
    : niceScale(0, maxStacked, { ...axis.nice, count: height < 150 ? 3 : 4 });
  const ticks = labelTicks(scale, axis.write);
  const left = gutter(ticks);
  const right = width - RIGHT;
  const bottom = height - BASE_LABEL;
  const at = (i: number) => (n === 1 ? (left + right) / 2 : left + ((right - left) * i) / (n - 1));
  const y = yOf(scale, TOP, bottom);

  const singleBarW = Math.min(44, Math.max(12, (right - left) * 0.24));

  return {
    count: n,
    start: n - 1,
    hit: (px) =>
      n === 1
        ? 0
        : clamp(Math.round(((px - left) / Math.max(1, right - left)) * (n - 1)), 0, n - 1),
    point: (i) => {
      const colTotal = rawTotals[i];
      const topY = layers.length > 0 ? y(layers[layers.length - 1].top[i]) : bottom;
      const rows = [...layers].reverse().map((layer) => ({
        label: layer.label,
        value: normalized
          ? `${percent(layer.share[i])} (${show(layer.raw[i])})`
          : layers.length > 1 && colTotal > 0
            ? `${show(layer.raw[i])} · ${percent(layer.share[i])}`
            : show(layer.raw[i]),
        color: layer.resolvedColor,
        sort: layer.raw[i],
      }));
      const trimmed = trimRows(rows);
      return {
        x: at(i),
        y: topY,
        title: titles?.[i] ?? x[i],
        rows:
          layers.length > 1
            ? [
                ...trimmed.rows,
                {
                  label: 'Total',
                  value: normalized ? `${show(colTotal)} (100%)` : show(colTotal),
                },
              ]
            : trimmed.rows,
        note: trimmed.note,
      };
    },
    mark: (i) => (
      <>
        <line x1={at(i)} x2={at(i)} y1={TOP} y2={bottom} className="stroke-line-strong" />
        {layers.map((layer) =>
          layer.raw[i] > 0 || layers.length === 1 ? (
            <Dot key={layer.id} x={at(i)} y={y(layer.top[i])} color={layer.resolvedColor} r={4} />
          ) : null,
        )}
      </>
    ),
    svg: (
      <>
        <defs>
          {layers.map((layer, j) => (
            <linearGradient key={layer.id} id={`${uid}-area-${j}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={layer.resolvedColor} stopOpacity={0.38} />
              <stop offset="100%" stopColor={layer.resolvedColor} stopOpacity={0.12} />
            </linearGradient>
          ))}
        </defs>
        <YAxis ticks={ticks} y={y} left={left} right={right} />
        <XLabels labels={spacedLabels(x, at, left, right)} y={height - 6} />
        {n === 1 ? (
          <g className="viz-grow-y" style={{ transformOrigin: `0 ${bottom}px` }}>
            {layers.map((layer) => {
              const yTop = y(layer.top[0]);
              const yBot = y(layer.base[0]);
              const h = Math.max(0, yBot - yTop);
              if (h <= 0) return null;
              return (
                <rect
                  key={layer.id}
                  x={at(0) - singleBarW / 2}
                  y={yTop}
                  width={singleBarW}
                  height={h}
                  rx={Math.min(4, h / 2)}
                  fill={layer.resolvedColor}
                  fillOpacity={0.78}
                />
              );
            })}
          </g>
        ) : (
          layers.map((layer, j) => {
            const topPts: Pt[] = x.map((_, i) => [at(i), y(layer.top[i])]);
            const botPts: Pt[] = x.map((_, i) => [at(i), y(layer.base[i])]);
            const topPath = smoothPath(topPts);
            const botPathRev = smoothPath([...botPts].reverse());
            const areaPath = `${topPath}L${botPathRev.slice(1)}Z`;
            return (
              <g key={layer.id} className="viz-reveal" style={delay(stagger(j, layers.length, 70, 240))}>
                <path d={areaPath} fill={`url(#${uid}-area-${j})`} />
                <path
                  d={topPath}
                  fill="none"
                  stroke={layer.resolvedColor}
                  strokeWidth={1.75}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            );
          })
        )}
        {todayIsPartial && n > 1 && (
          <line
            x1={at(n - 1)}
            x2={at(n - 1)}
            y1={TOP}
            y2={bottom}
            className="viz-fade stroke-line-strong"
            strokeDasharray="3 4"
          />
        )}
      </>
    ),
  };
}

/** Multi-series smooth stacked area chart with optional 100% share normalization and legend soloing. */
export function StackedAreaChart({
  x,
  series,
  normalized = false,
  format,
  formatValue,
  tickFormat,
  interactiveLegend = true,
  titles,
  todayIsPartial,
  header,
  table,
  ...frame
}: StackedAreaChartProps) {
  const uid = svgId(useId());
  const [soloId, setSoloId] = useState<string | null>(null);
  const resolvedFormat = formatValue ?? format;
  const show = resolvedFormat ?? money;

  const coloredSeries = useMemo(
    () =>
      series.map((s, i) => ({
        ...s,
        resolvedColor: seriesColor(s, i),
      })),
    [series],
  );

  const activeSolo = soloId && coloredSeries.some((s) => s.id === soloId) ? soloId : null;
  const visibleSeries = useMemo(
    () => (activeSolo ? coloredSeries.filter((s) => s.id === activeSolo) : coloredSeries),
    [coloredSeries, activeSolo],
  );

  const empty = x.length === 0 || coloredSeries.length === 0;

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    const cols = [
      { label: 'Period', align: 'left' as const },
      ...visibleSeries.map((s) => ({ label: s.label, align: 'right' as const })),
      ...(visibleSeries.length > 1 ? [{ label: 'Total', align: 'right' as const }] : []),
    ];
    const rows = x.map((label, i) => {
      const vals = visibleSeries.map((s) => Math.max(0, safe(s.values[i])));
      const rowTotal = total(vals);
      const formatted = vals.map((v) =>
        normalized ? (rowTotal > 0 ? percent((100 * v) / rowTotal) : '0%') : show(v),
      );
      return [
        titles?.[i] ?? label,
        ...formatted,
        ...(visibleSeries.length > 1 ? [show(rowTotal)] : []),
      ];
    });
    return { columns: cols, rows };
  }, [empty, visibleSeries, x, titles, normalized, show]);

  const legend =
    !empty && interactiveLegend && coloredSeries.length > 1 ? (
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Series legend">
        {coloredSeries.map((s) => {
          const isSolo = activeSolo === s.id;
          const isDimmed = activeSolo !== null && !isSolo;
          return (
            <button
              key={s.id}
              type="button"
              aria-pressed={isSolo}
              onClick={() => setSoloId((prev) => (prev === s.id ? null : s.id))}
              className={cn(
                'viz-interactive-pill inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-caption font-medium',
                isSolo
                  ? 'border-plot bg-accent-subtle text-plot'
                  : 'border-line bg-card text-ink hover:border-line-strong hover:bg-well',
                isDimmed && 'opacity-45',
              )}
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-[2px]"
                style={{ backgroundColor: s.resolvedColor }}
              />
              <span className="max-w-[140px] truncate">{s.label}</span>
            </button>
          );
        })}
        {activeSolo && (
          <button
            type="button"
            onClick={() => setSoloId(null)}
            className="viz-interactive-pill inline-flex min-h-7 items-center rounded-full px-2 text-caption font-medium text-plot hover:underline"
          >
            Show all
          </button>
        )}
      </div>
    ) : null;

  const combinedHeader =
    header || legend ? (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {header}
        {legend}
      </div>
    ) : undefined;

  return (
    <VizFrame
      name="StackedAreaChart"
      height={276}
      {...frame}
      header={combinedHeader}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        buildStackedAreaDrawing(width, height, {
          uid,
          x,
          series: visibleSeries,
          normalized,
          format: resolvedFormat,
          tickFormat,
          titles,
          todayIsPartial,
        })
      }
    />
  );
}
