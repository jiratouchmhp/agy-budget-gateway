import { useMemo } from 'react';
import { SERIES_COLORS } from '../ui/colors';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { Note, YAxis, delay, gutter, stagger, yOf } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, overlaps, safe, type Rect } from './scale';
import { count, fit, money, placeLabels, textWidth, type Format } from './text';

export type QuadrantTone = 'cobalt' | 'good' | 'warn' | 'hot' | 'bad' | 'neutral';

export interface QuadrantScatterPoint {
  id: string;
  label: string;
  x: number;
  y: number;
  /** Optional bubble sizing metric (e.g. spend or active users). */
  size?: number;
  /** Semantic tone mapped to Preline v5 Pro tokens. */
  tone?: QuadrantTone;
  /** Explicit CSS variable color (overrides `tone`). */
  color?: string;
  /** Optional extra metadata rows for the hover card. */
  meta?: ReadonlyArray<{ label: string; value: string }>;
}

export interface QuadrantScatterChartProps extends VizBaseProps {
  points: readonly QuadrantScatterPoint[];
  xLabel: string;
  yLabel: string;
  xFormat?: Format;
  yFormat?: Format;
  sizeLabel?: string;
  sizeFormat?: Format;
  /** Explicit X crosshair threshold (defaults to median of point X values). */
  xThreshold?: number;
  /** Explicit Y crosshair threshold (defaults to median of point Y values). */
  yThreshold?: number;
  /** Corner labels: `[topLeft, topRight, bottomLeft, bottomRight]`. */
  quadrantLabels?: readonly [topLeft: string, topRight: string, bottomLeft: string, bottomRight: string];
  /** Makes every scatter bubble clickable. */
  onSelect?: (id: string) => void;
  selectedId?: string | null;
}

const TOP = 30;
const FOOT = 40;
const MAX_R = 22;

function resolvePointColor(point: QuadrantScatterPoint, index: number): string {
  if (point.color) return point.color;
  switch (point.tone) {
    case 'good':
      return 'var(--good-fill)';
    case 'warn':
      return 'var(--warn-fill)';
    case 'hot':
      return 'var(--hot-fill)';
    case 'bad':
      return 'var(--bad-fill)';
    case 'neutral':
      return 'var(--viz-0)';
    case 'cobalt':
      return 'var(--viz-1)';
    default:
      return SERIES_COLORS[index % SERIES_COLORS.length];
  }
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeScatterLeader(
  cx: number,
  cy: number,
  r: number,
  box: Rect,
): { x1: number; y1: number; x2: number; y2: number } | null {
  const tx = clamp(cx, box.x - 2, box.x + box.w + 2);
  const ty = clamp(cy, box.y + 3, box.y + box.h - 2);
  const vx = tx - cx;
  const vy = ty - cy;
  const dist = Math.hypot(vx, vy);
  if (dist <= r + 7) return null;
  const ux = vx / dist;
  const uy = vy / dist;
  const x1 = cx + ux * (r + 2);
  const y1 = cy + uy * (r + 2);
  const x2 = tx - ux * 3;
  const y2 = ty - uy * 3;
  if (Math.hypot(x2 - x1, y2 - y1) < 4) return null;
  return { x1, y1, x2, y2 };
}

/** Pure geometry builder for QuadrantScatterChart (exported for unit tests). */
export function buildQuadrantScatterDrawing(
  width: number,
  height: number,
  {
    points,
    xLabel,
    yLabel,
    xFormat = count,
    yFormat = count,
    sizeLabel = 'Spend',
    sizeFormat = money,
    xThreshold,
    yThreshold,
    quadrantLabels,
    onSelect,
    selectedId,
  }: Pick<
    QuadrantScatterChartProps,
    | 'points'
    | 'xLabel'
    | 'yLabel'
    | 'xFormat'
    | 'yFormat'
    | 'sizeLabel'
    | 'sizeFormat'
    | 'xThreshold'
    | 'yThreshold'
    | 'quadrantLabels'
    | 'onSelect'
    | 'selectedId'
  >,
): VizDrawing {
  const xs = points.map((p) => safe(p.x));
  const ys = points.map((p) => safe(p.y));
  const sizes = points.map((p) => Math.max(0, safe(p.size)));
  const biggestSize = maxOf(sizes);
  const hasSize = points.some((p) => p.size !== undefined);

  const crossX = xThreshold !== undefined && Number.isFinite(xThreshold) ? xThreshold : medianOf(xs);
  const crossY = yThreshold !== undefined && Number.isFinite(yThreshold) ? yThreshold : medianOf(ys);

  const dense = points.length > 8;
  const maxR = dense ? 18 : MAX_R;
  const minR = 7;
  const radius = (i: number) =>
    hasSize && biggestSize > 0 ? minR + (maxR - minR) * Math.sqrt(sizes[i] / biggestSize) : 9;

  const lowX = Math.min(minOf(xs, Infinity), crossX);
  const highX = Math.max(maxOf(xs, -Infinity), crossX);
  const lowY = Math.min(minOf(ys, Infinity), crossY);
  const highY = Math.max(maxOf(ys, -Infinity), crossY);

  const closeX = points.length > 1 && lowX > 0 && lowX > highX * 0.35;
  const xSpan = highX - lowX;
  const padX = Math.max(
    xSpan * 0.14,
    Math.abs(highX) * 0.08,
    highX > 0 ? highX * 0.05 : 0.001,
  );
  const xScale = closeX
    ? niceScale(Math.max(0, lowX - padX), highX + padX, { tight: true, count: width < 420 ? 3 : 5 })
    : niceScale(
        Math.min(0, lowX),
        highX + (highX === lowX ? Math.max(Math.abs(highX) * 0.5, highX > 0 ? highX * 0.25 : 1) : padX * 0.4),
        {
          count: width < 420 ? 3 : 5,
        },
      );

  const closeY = points.length > 1 && lowY > 0 && lowY > highY * 0.35;
  const padY = Math.max((highY - lowY) * 0.14, Math.abs(highY) * 0.04, 1);
  const yScale = closeY
    ? niceScale(lowY - padY, highY + padY, { tight: true, count: height < 200 ? 3 : 4 })
    : niceScale(Math.min(0, lowY), highY + (highY === lowY ? Math.max(1, highY * 0.5) : padY * 0.4), {
        count: height < 200 ? 3 : 4,
      });

  const yTicks = labelTicks(yScale, yFormat);
  const left = gutter(yTicks);
  const right = width - 18;
  const bottom = height - FOOT;

  const spanX = xScale.max - xScale.min || 1;

  // Keep bubbles near edges from colliding with axis ticks
  const padPx = Math.min(maxR + 4, (right - left) * 0.08);
  const plotLeft = left + padPx;
  const plotRight = Math.max(plotLeft + 40, right - padPx);
  const plotTop = TOP + 8;
  const plotFloor = Math.max(plotTop + 40, bottom - padPx);

  const xOf = (v: number) => plotLeft + ((plotRight - plotLeft) * (safe(v) - xScale.min)) / spanX;
  const y = yOf(yScale, plotTop, plotFloor);

  const spots = points.map((p, i) => ({
    x: xOf(p.x),
    y: y(p.y),
    r: radius(i),
    color: resolvePointColor(p, i),
  }));
  const circleBoxes: Rect[] = spots.map((s) => ({
    x: s.x - s.r,
    y: s.y - s.r,
    w: s.r * 2,
    h: s.r * 2,
  }));

  const cx = clamp(xOf(crossX), plotLeft, plotRight);
  const cy = clamp(y(crossY), plotTop, plotFloor);

  // Reserve corner quadrant label boxes so point labels never collide with them
  const taken: Rect[] = [];
  const halfW = Math.max(40, (plotRight - plotLeft) * 0.44);
  const cornerSpecs = quadrantLabels
    ? [
        { text: fit(quadrantLabels[0], halfW, 500), x: left + 6, y: TOP + 10, anchor: 'start' as const },
        { text: fit(quadrantLabels[1], halfW, 500), x: right - 6, y: TOP + 10, anchor: 'end' as const },
        { text: fit(quadrantLabels[2], halfW, 500), x: left + 6, y: bottom - 6, anchor: 'start' as const },
        { text: fit(quadrantLabels[3], halfW, 500), x: right - 6, y: bottom - 6, anchor: 'end' as const },
      ]
    : [];

  for (const c of cornerSpecs) {
    if (!c.text) continue;
    const w = textWidth(c.text, 500);
    taken.push({
      x: c.anchor === 'start' ? c.x : c.x - w,
      y: c.y - 12,
      w,
      h: 15,
    });
  }

  const clear = (b: Rect, self = -1) =>
    b.x >= left &&
    b.x + b.w <= width - 2 &&
    b.y >= TOP &&
    b.y + b.h <= bottom &&
    !taken.some((t) => overlaps(t, b, 3)) &&
    !circleBoxes.some((o, k) => k !== self && overlaps(o, b, 2));

  // Collision-safe labels prioritizing outliers farthest from crosshair center + largest bubbles
  const outlierOrder = points
    .map((_, i) => i)
    .sort((a, b) => {
      const distB = Math.hypot((spots[b].x - cx) / Math.max(1, plotRight - plotLeft), (spots[b].y - cy) / Math.max(1, plotFloor - plotTop));
      const distA = Math.hypot((spots[a].x - cx) / Math.max(1, plotRight - plotLeft), (spots[a].y - cy) / Math.max(1, plotFloor - plotTop));
      return distB - distA || spots[b].r - spots[a].r;
    });

  const maxLabels = width < 420 ? 4 : 8;
  const placedNames: Array<{
    i: number;
    x: number;
    y: number;
    text: string;
    leader: { x1: number; y1: number; x2: number; y2: number } | null;
  }> = [];
  for (const i of outlierOrder) {
    if (placedNames.length >= maxLabels) break;
    const s = spots[i];
    const text = fit(points[i].label, 140, 600);
    if (!text) continue;
    const w = textWidth(text, 600);
    const maxX = Math.max(left + 2, width - w - 2);
    const centeredX = clamp(s.x - w / 2, left + 2, maxX);
    const diag = Math.round(s.r * 0.72);
    const candidates: Array<{ x: number; y: number; wantsLeader: boolean }> = [
      // 4 cardinal directions
      { x: s.x + s.r + 6, y: s.y + 4, wantsLeader: false },
      { x: s.x - s.r - 6 - w, y: s.y + 4, wantsLeader: false },
      { x: centeredX, y: s.y - s.r - 6, wantsLeader: Math.abs(centeredX + w / 2 - s.x) > 14 },
      { x: centeredX, y: s.y + s.r + 15, wantsLeader: Math.abs(centeredX + w / 2 - s.x) > 14 },
      // 4 near diagonal offset spots
      { x: s.x + diag + 11, y: s.y - diag - 7, wantsLeader: true },
      { x: s.x + diag + 11, y: s.y + diag + 18, wantsLeader: true },
      { x: s.x - diag - 11 - w, y: s.y - diag - 7, wantsLeader: true },
      { x: s.x - diag - 11 - w, y: s.y + diag + 18, wantsLeader: true },
      // 4 extended diagonal offset spots for tight clusters
      { x: s.x + s.r + 22, y: s.y - s.r - 12, wantsLeader: true },
      { x: s.x + s.r + 22, y: s.y + s.r + 22, wantsLeader: true },
      { x: s.x - s.r - 22 - w, y: s.y - s.r - 12, wantsLeader: true },
      { x: s.x - s.r - 22 - w, y: s.y + s.r + 22, wantsLeader: true },
    ];
    const chosen = candidates.find((c) => clear({ x: c.x, y: c.y - 12, w, h: 15 }, i));
    if (!chosen) continue;
    const box = { x: chosen.x, y: chosen.y - 12, w, h: 15 };
    taken.push(box);
    placedNames.push({
      i,
      x: chosen.x,
      y: chosen.y,
      text,
      leader: chosen.wantsLeader ? computeScatterLeader(s.x, s.y, s.r, box) : null,
    });
  }

  const byX = points.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const drawOrder = points.map((_, i) => i).sort((a, b) => spots[b].r - spots[a].r);
  const hasSelected = selectedId !== undefined && selectedId !== null;

  return {
    count: points.length,
    start: byX.indexOf(outlierOrder[0] ?? 0),
    hit: (px, py) => {
      let best = -1;
      let least = Infinity;
      spots.forEach((s, i) => {
        const d = Math.hypot(s.x - px, s.y - py);
        if (d <= s.r + 8 && d < least) {
          best = i;
          least = d;
        }
      });
      return best < 0 ? null : byX.indexOf(best);
    },
    point: (k) => {
      const i = byX[k];
      const p = points[i];
      return {
        x: spots[i].x,
        y: spots[i].y - spots[i].r,
        title: p.label,
        rows: [
          { label: xLabel, value: xFormat(xs[i]), color: spots[i].color },
          { label: yLabel, value: yFormat(ys[i]) },
          ...(p.size !== undefined ? [{ label: sizeLabel, value: sizeFormat(sizes[i]) }] : []),
          ...(p.meta ?? []),
        ],
        ...(onSelect ? { note: 'Select to inspect' } : {}),
      };
    },
    mark: (k) => {
      const i = byX[k];
      const s = spots[i];
      return (
        <circle
          cx={s.x}
          cy={s.y}
          r={s.r + 3}
          fill="none"
          stroke={s.color}
          strokeWidth={2.5}
        />
      );
    },
    control: onSelect
      ? (k) => {
          const i = byX[k];
          const s = spots[i];
          const hitR = Math.max(12, s.r + 3);
          return {
            rect: { x: s.x - hitR, y: s.y - hitR, w: hitR * 2, h: hitR * 2 },
            onSelect: () => onSelect(points[i].id),
            pressed: selectedId === points[i].id,
            radius: hitR,
          };
        }
      : undefined,
    svg: (
      <>
        <YAxis ticks={yTicks} y={y} left={left} right={right} />
        <text x={0} y={12} className="fill-muted text-caption font-medium">
          {fit(yLabel, width, 500)}
        </text>
        {placeLabels(
          labelTicks(xScale, xFormat).map((t, i) => ({ key: i, x: xOf(t.value), text: t.text })),
          left,
          right,
        ).map((l) => (
          <text key={l.key} x={l.x} y={bottom + 17} textAnchor="middle" className="fill-muted text-caption">
            {l.text}
          </text>
        ))}
        <text x={(left + right) / 2} y={height - 4} textAnchor="middle" className="fill-muted text-caption font-medium">
          {fit(xLabel, right - left, 500)}
        </text>

        {/* Dashed quadrant reference crosshairs */}
        <g className="viz-fade" style={delay(80)}>
          <line
            x1={cx}
            x2={cx}
            y1={TOP}
            y2={bottom}
            className="stroke-line-strong"
            strokeWidth={1.25}
            strokeDasharray="4 4"
          />
          <line
            x1={left}
            x2={right}
            y1={cy}
            y2={cy}
            className="stroke-line-strong"
            strokeWidth={1.25}
            strokeDasharray="4 4"
          />
        </g>

        {/* Subtle corner quadrant labels */}
        {cornerSpecs.map(
          (c, idx) =>
            c.text && (
              <text
                key={idx}
                x={c.x}
                y={c.y}
                textAnchor={c.anchor}
                className="viz-halo viz-fade fill-muted text-caption font-medium"
                opacity={0.85}
              >
                {c.text}
              </text>
            ),
        )}

        {/* Scatter / bubble points */}
        {drawOrder.map((i, k) => {
          const s = spots[i];
          const isSelected = selectedId === points[i].id;
          const isDimmed = hasSelected && !isSelected;
          return (
            <g
              key={points[i].id}
              className="viz-fade viz-cell-transition"
              style={{
                ...delay(120 + stagger(k, drawOrder.length, 35, 360)),
                opacity: isDimmed ? 0.3 : undefined,
              }}
            >
              <circle
                cx={s.x}
                cy={s.y}
                r={s.r}
                fill={s.color}
                fillOpacity={isSelected ? 0.34 : 0.2}
                stroke={s.color}
                strokeWidth={isSelected ? 2.5 : 1.75}
              />
              <circle cx={s.x} cy={s.y} r={2.25} fill={s.color} />
            </g>
          );
        })}

        {/* Collision-safe point labels with subtle hairline leader lines */}
        {placedNames.map((nm) => (
          <g key={nm.i} className="viz-fade" style={delay(280)}>
            {nm.leader ? (
              <line
                x1={nm.leader.x1}
                y1={nm.leader.y1}
                x2={nm.leader.x2}
                y2={nm.leader.y2}
                className="stroke-line-strong"
                strokeWidth={1}
                strokeDasharray="2 2"
              />
            ) : null}
            <Note x={nm.x} y={nm.y} anchor="start">
              {nm.text}
            </Note>
          </g>
        ))}
      </>
    ),
  };
}

/** Scatter/bubble quadrant chart with median or explicit X/Y crosshairs and collision-safe labels. */
export function QuadrantScatterChart({
  points,
  xLabel,
  yLabel,
  xFormat = count,
  yFormat = count,
  sizeLabel = 'Spend',
  sizeFormat = money,
  xThreshold,
  yThreshold,
  quadrantLabels,
  onSelect,
  selectedId,
  table,
  ...frame
}: QuadrantScatterChartProps) {
  const empty = points.length === 0;
  const hasSize = points.some((p) => p.size !== undefined);

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    return {
      columns: [
        { label: 'Name', align: 'left' },
        { label: xLabel, align: 'right' },
        { label: yLabel, align: 'right' },
        ...(hasSize ? [{ label: sizeLabel, align: 'right' as const }] : []),
      ],
      rows: points.map((p) => [
        p.label,
        xFormat(safe(p.x)),
        yFormat(safe(p.y)),
        ...(hasSize ? [p.size !== undefined ? sizeFormat(safe(p.size)) : '—'] : []),
      ]),
    };
  }, [empty, points, xLabel, yLabel, xFormat, yFormat, hasSize, sizeLabel, sizeFormat]);

  return (
    <VizFrame
      name="QuadrantScatterChart"
      height={320}
      {...frame}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        buildQuadrantScatterDrawing(width, height, {
          points,
          xLabel,
          yLabel,
          xFormat,
          yFormat,
          sizeLabel,
          sizeFormat,
          xThreshold,
          yThreshold,
          quadrantLabels,
          onSelect,
          selectedId,
        })
      }
    />
  );
}
