import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { Note, YAxis, delay, gutter, stagger, yOf } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, overlaps, safe, type Rect } from './scale';
import { fit, money, percent, placeLabels, textWidth, type Format } from './text';

export interface BubblePoint {
  id: string;
  label: string;
  x: number;
  y: number;
  /** Decides how large the circle is. Without it all are the same. */
  size?: number;
  color?: string;
  /** Drawn in the middle, for example a vendor logo of 14 pixels. */
  icon?: ReactNode;
}

export interface BubbleChartProps extends VizBaseProps {
  points: readonly BubblePoint[];
  xLabel: string;
  yLabel: string;
  /** Draws the line where both sides are equal. Give a text to name it. */
  fairLine?: boolean | string;
  /** Percentages by default. */
  xFormat?: Format;
  yFormat?: Format;
  /** What `size` means, for the hover card. */
  sizeLabel?: string;
  sizeFormat?: Format;
}

export interface LeaderSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PlacedBubbleLabel {
  i: number;
  id: string;
  x: number;
  y: number;
  text: string;
  leader: LeaderSegment | null;
}

export interface BubbleChartDrawing extends VizDrawing {
  placedNames: PlacedBubbleLabel[];
  unlabeledIndices: number[];
}

const TOP = 30;
const FOOT = 38;
const LARGEST = 24;

const exact: Format = (v) => (v > 0 && v < 1 ? '<1%' : `${Number(v.toFixed(1))}%`);
const axisTextFor = (f: Format | undefined) => f ?? ((v: number) => (Number.isInteger(v) ? percent(v) : `${v}%`));

/** Computes a crisp 1px leader line from the bubble edge to the nearest edge of a label box. */
function computeLeaderSegment(
  cx: number,
  cy: number,
  r: number,
  box: Rect,
): LeaderSegment | null {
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

/** Pure geometry builder for BubbleChart (exported for unit tests and legend synchronization). */
export function buildBubbleChartDrawing(
  width: number,
  height: number,
  {
    points,
    xLabel,
    yLabel,
    fairLine,
    xFormat,
    yFormat,
    sizeLabel = 'Spend',
    sizeFormat = money,
    highlightedId = null,
  }: Pick<
    BubbleChartProps,
    'points' | 'xLabel' | 'yLabel' | 'fairLine' | 'xFormat' | 'yFormat' | 'sizeLabel' | 'sizeFormat'
  > & { highlightedId?: string | null },
): BubbleChartDrawing {
  const xs = points.map((p) => safe(p.x));
  const ys = points.map((p) => safe(p.y));
  const sizes = points.map((p) => Math.max(0, safe(p.size)));
  const biggest = maxOf(sizes);
  const dense = points.length > 6;
  const maxR = dense ? 20 : LARGEST;
  const small = points.some((p) => p.icon) ? (dense ? 10 : 11) : 7;
  const radius = (i: number) => (biggest > 0 ? small + (maxR - small) * Math.sqrt(sizes[i] / biggest) : 12);

  const yScale = niceScale(minOf(ys), maxOf(ys), { count: 4 });
  const ticks = labelTicks(yScale, axisTextFor(yFormat));
  const left = gutter(ticks);
  const right = width - 26;
  const bottom = height - FOOT;
  const lowX = minOf(xs, Infinity);
  const highX = maxOf(xs, -Infinity);
  // When all values are close together the scale zooms in, otherwise it starts at zero.
  const close = points.length > 1 && lowX > highX * 0.4;
  const pad = close ? Math.max((highX - lowX) * 0.16, highX * 0.01) : 0;
  const xScale = close
    ? niceScale(lowX - pad, highX + pad, { tight: true, count: width < 420 ? 3 : 5 })
    : niceScale(0, Math.min(!xFormat && highX <= 100 ? 100 : Infinity, highX * (points.length === 1 ? 2 : 1.12)), {
        count: width < 420 ? 3 : 5,
      });
  // Circles next to an axis push it away, so that they never cover its numbers.
  const space = (d: number) => (v: number, i: number) => Math.max(0, radius(i) + 2 - d * v);
  const spanX = xScale.max - xScale.min || 1;
  const spanY = yScale.max - yScale.min || 1;
  const start = left + maxOf(xs.map((v) => (v - xScale.min) / spanX).map(space(right - left)));
  const floor = bottom - maxOf(ys.map((v) => (v - yScale.min) / spanY).map(space(bottom - TOP)));
  const at = (v: number) => start + ((right - start) * (safe(v) - xScale.min)) / spanX;
  const y = yOf(yScale, TOP, floor);
  const spots = points.map((p, i) => ({ x: at(p.x), y: y(p.y), r: radius(i) }));
  const boxes: Rect[] = spots.map((s) => ({ x: s.x - s.r, y: s.y - s.r, w: s.r * 2, h: s.r * 2 }));

  const taken: Rect[] = [];
  const clear = (b: Rect, self = -1) =>
    b.x >= left &&
    b.x + b.w <= width - 2 &&
    b.y >= 16 &&
    b.y + b.h <= bottom &&
    !taken.some((t) => overlaps(t, b, 3)) &&
    !boxes.some((o, k) => k !== self && overlaps(o, b, 2));

  // The line of equal shares, cut to the part that is visible.
  const from = Math.max(xScale.min, yScale.min);
  const to = Math.min(xScale.max, yScale.max);
  const line = fairLine && to > from ? { x1: at(from), y1: y(from), x2: at(to), y2: y(to) } : null;
  const lineText = typeof fairLine === 'string' ? fairLine : 'Equal share (1:1)';
  let lineNote: { x: number; y: number } | null = null;
  if (line) {
    const w = textWidth(lineText);
    for (const t of [1, 0.75, 0.5, 0.25]) {
      for (const side of [18, -8]) {
        const x = Math.min(line.x1 + (line.x2 - line.x1) * t, width) - w;
        const slope = (line.y2 - line.y1) / (line.x2 - line.x1 || 1);
        const edge = side > 0 ? x : x + w;
        const ly = line.y1 + slope * (Math.max(line.x1, edge) - line.x1) + side;
        const box = { x, y: ly - 12, w, h: 15 };
        if (!lineNote && clear(box)) {
          lineNote = { x, y: ly };
          taken.push(box);
        }
      }
    }
  }

  // Place collision-free inline labels across 8+ directions (with subtle hairline leader lines for offset positions).
  const placedNames: PlacedBubbleLabel[] = [];
  const maxNames = width < 420 ? 4 : 8;
  const maxLabelW = width < 420 ? 124 : 168;
  const lineClear = (b: Rect) => {
    if (!line) return true;
    const dx = line.x2 - line.x1 || 1;
    const slope = (line.y2 - line.y1) / dx;
    for (const px of [b.x, b.x + b.w / 2, b.x + b.w]) {
      if (px < Math.min(line.x1, line.x2) - 4 || px > Math.max(line.x1, line.x2) + 4) continue;
      const ly = line.y1 + slope * (px - line.x1);
      if (ly >= b.y - 4 && ly <= b.y + b.h + 4) return false;
    }
    return true;
  };
  const order = points
    .map((_, i) => i)
    .sort((a, b) => spots[b].r - spots[a].r || Math.abs(ys[b] - xs[b]) - Math.abs(ys[a] - xs[a]));

  for (const i of order) {
    if (placedNames.length >= maxNames) break;
    const s = spots[i];
    const text = fit(points[i].label, maxLabelW, 600);
    if (!text) continue;
    const w = textWidth(text, 600);
    const maxX = Math.max(left + 2, width - w - 2);
    const centeredX = clamp(s.x - w / 2, left + 2, maxX);
    const diag = Math.round(s.r * 0.72);
    const candidates: Array<{ x: number; y: number; wantsLeader: boolean }> = [
      // 4 direct cardinal positions
      { x: s.x + s.r + 7, y: s.y + 4, wantsLeader: false },
      { x: s.x - s.r - 7 - w, y: s.y + 4, wantsLeader: false },
      { x: centeredX, y: s.y - s.r - 7, wantsLeader: Math.abs(centeredX + w / 2 - s.x) > 14 },
      { x: centeredX, y: s.y + s.r + 16, wantsLeader: Math.abs(centeredX + w / 2 - s.x) > 14 },
      // 4 near diagonal positions
      { x: s.x + diag + 11, y: s.y - diag - 7, wantsLeader: true },
      { x: s.x + diag + 11, y: s.y + diag + 18, wantsLeader: true },
      { x: s.x - diag - 11 - w, y: s.y - diag - 7, wantsLeader: true },
      { x: s.x - diag - 11 - w, y: s.y + diag + 18, wantsLeader: true },
      // 4 extended diagonal offset positions for tightly stacked clusters
      { x: s.x + s.r + 22, y: s.y - s.r - 12, wantsLeader: true },
      { x: s.x + s.r + 22, y: s.y + s.r + 22, wantsLeader: true },
      { x: s.x - s.r - 22 - w, y: s.y - s.r - 12, wantsLeader: true },
      { x: s.x - s.r - 22 - w, y: s.y + s.r + 22, wantsLeader: true },
      // 6 wider radial offsets when clusters sit near an axis edge
      { x: centeredX, y: s.y - s.r - 24, wantsLeader: true },
      { x: centeredX, y: s.y + s.r + 33, wantsLeader: true },
      { x: s.x + s.r + 36, y: s.y - 18, wantsLeader: true },
      { x: s.x + s.r + 36, y: s.y + 26, wantsLeader: true },
      { x: s.x - s.r - 36 - w, y: s.y - 18, wantsLeader: true },
      { x: s.x - s.r - 36 - w, y: s.y + 26, wantsLeader: true },
    ];

    // Prefer slots clear of the 1:1 line; fall back to any bubble/label-clear slot since Note has a halo.
    const spot =
      candidates.find((c) => {
        const box = { x: c.x, y: c.y - 12, w, h: 15 };
        return clear(box, i) && lineClear(box);
      }) ??
      candidates.find((c) => {
        const box = { x: c.x, y: c.y - 12, w, h: 15 };
        return clear(box, i);
      });
    if (!spot) continue;
    const box = { x: spot.x, y: spot.y - 12, w, h: 15 };
    taken.push(box);
    placedNames.push({
      i,
      id: points[i].id,
      x: spot.x,
      y: spot.y,
      text,
      leader: spot.wantsLeader ? computeLeaderSegment(s.x, s.y, s.r, box) : null,
    });
  }

  const labeledSet = new Set(placedNames.map((n) => n.i));
  const unlabeledIndices = order.filter((i) => !labeledSet.has(i));

  const byX = points.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const drawn = points.map((_, i) => i).sort((a, b) => spots[b].r - spots[a].r);
  const hasHighlight = Boolean(highlightedId && points.some((p) => p.id === highlightedId));

  return {
    placedNames,
    unlabeledIndices,
    count: points.length,
    start: byX.indexOf(order[0] ?? 0),
    hit: (px, py) => {
      let best = -1;
      let least = Infinity;
      spots.forEach((s, i) => {
        const d = Math.hypot(s.x - px, s.y - py);
        if (d <= s.r + 6 && d < least) [best, least] = [i, d];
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
          ...(p.size !== undefined ? [{ label: sizeLabel, value: sizeFormat(sizes[i]) }] : []),
          { label: xLabel, value: (xFormat ?? exact)(xs[i]) },
          { label: yLabel, value: (yFormat ?? exact)(ys[i]) },
        ],
      };
    },
    mark: (k) => {
      const s = spots[byX[k]];
      return (
        <circle
          cx={s.x}
          cy={s.y}
          r={s.r + 2}
          fill="none"
          stroke={points[byX[k]].color ?? 'var(--viz-1)'}
          strokeWidth={2.5}
        />
      );
    },
    svg: (
      <>
        <YAxis ticks={ticks} y={y} left={left} right={right} />
        <text x={0} y={11} className="fill-muted text-caption">
          {fit(yLabel, width)}
        </text>
        {placeLabels(
          labelTicks(xScale, axisTextFor(xFormat)).map((t, i) => ({ key: i, x: at(t.value), text: t.text })),
          left - 10,
          width,
        ).map((l) => (
          <text key={l.key} x={l.x} y={bottom + 17} textAnchor="middle" className="fill-muted text-caption">
            {l.text}
          </text>
        ))}
        <text x={(left + right) / 2} y={height - 3} textAnchor="middle" className="fill-muted text-caption">
          {fit(xLabel, right - left)}
        </text>
        {line && <line className="viz-fade stroke-muted" {...line} strokeWidth={1.5} strokeDasharray="4 4" />}
        {drawn.map((i, k) => {
          const isHighlighted = hasHighlight && points[i].id === highlightedId;
          const isDimmed = hasHighlight && !isHighlighted;
          const color = points[i].color ?? 'var(--viz-1)';
          return (
            <g
              key={points[i].id}
              className="viz-fade viz-cell-transition"
              style={{
                ...delay(150 + stagger(k, drawn.length, 50, 450)),
                opacity: isDimmed ? 0.28 : undefined,
              }}
            >
              <circle
                cx={spots[i].x}
                cy={spots[i].y}
                r={spots[i].r}
                fill={color}
                fillOpacity={isHighlighted ? 0.3 : 0.16}
                stroke={color}
                strokeWidth={isHighlighted ? 2.25 : 1.5}
              />
              {isHighlighted ? (
                <circle
                  cx={spots[i].x}
                  cy={spots[i].y}
                  r={spots[i].r + 3}
                  fill="none"
                  stroke={color}
                  strokeWidth={2}
                />
              ) : null}
            </g>
          );
        })}
        {lineNote && (
          <text x={lineNote.x} y={lineNote.y} className="viz-halo viz-fade fill-muted text-caption">
            {lineText}
          </text>
        )}
        {placedNames.map((nm) => {
          const isHighlighted = hasHighlight && nm.id === highlightedId;
          const isDimmed = hasHighlight && !isHighlighted;
          return (
            <g
              key={nm.i}
              className="viz-fade viz-cell-transition"
              style={isDimmed ? { opacity: 0.35 } : undefined}
            >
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
          );
        })}
        {hasHighlight &&
          drawn
            .filter((i) => points[i].id === highlightedId && !labeledSet.has(i))
            .map((i) => {
              const s = spots[i];
              const text = fit(points[i].label, maxLabelW, 600);
              if (!text) return null;
              const w = textWidth(text, 600);
              const x = clamp(s.x - w / 2, left + 2, Math.max(left + 2, width - w - 2));
              const ly = s.y - s.r - 8 >= 26 ? s.y - s.r - 8 : s.y + s.r + 16;
              return (
                <g key={`hl-${points[i].id}`}>
                  <Note x={x} y={ly} anchor="start">
                    {text}
                  </Note>
                </g>
              );
            })}
      </>
    ),
    html: drawn.map((i, k) => {
      if (!points[i].icon) return null;
      const isDimmed = hasHighlight && points[i].id !== highlightedId;
      return (
        <span
          key={points[i].id}
          aria-hidden="true"
          className="viz-fade viz-cell-transition pointer-events-none absolute grid size-4 -translate-x-1/2 -translate-y-1/2 place-items-center"
          style={{
            left: spots[i].x,
            top: spots[i].y,
            ...delay(150 + stagger(k, drawn.length, 50, 450)),
            ...(isDimmed ? { opacity: 0.3 } : {}),
          }}
        >
          {points[i].icon}
        </span>
      );
    }),
  };
}

/** Compact interactive legend row shown beneath BubbleChart when any bubble could not fit an inline label. */
export function BubbleChartLegend({
  points,
  yFormat,
  highlightedId,
  onHighlight,
}: {
  points: readonly BubblePoint[];
  yFormat?: Format;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const formatShare = yFormat ?? exact;
  return (
    <div
      role="group"
      aria-label="Chart items legend"
      data-testid="bubble-chart-legend"
      className="mt-2.5 flex flex-wrap items-center gap-1.5"
    >
      {points.map((p) => {
        const active = highlightedId === p.id;
        return (
          <button
            key={p.id}
            type="button"
            aria-pressed={active}
            data-testid={`bubble-legend-pill-${p.id}`}
            onMouseEnter={() => onHighlight(p.id)}
            onMouseLeave={() => onHighlight(null)}
            onFocus={() => onHighlight(p.id)}
            onBlur={() => onHighlight(null)}
            onClick={() => onHighlight(active ? null : p.id)}
            className={cn(
              'viz-interactive-pill inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-caption font-medium',
              active
                ? 'border-plot bg-accent-subtle text-plot'
                : 'border-line bg-card text-ink hover:border-line-strong hover:bg-well',
            )}
          >
            {p.icon ? (
              <span aria-hidden="true" className="grid size-3.5 shrink-0 place-items-center">
                {p.icon}
              </span>
            ) : (
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: p.color ?? 'var(--viz-1)' }}
              />
            )}
            <span className="max-w-[150px] truncate">{p.label}</span>
            <span className="font-mono-tabular text-muted">{formatShare(safe(p.y))}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Two shares against each other, with a circle for each item. */
export function BubbleChart({
  points,
  xLabel,
  yLabel,
  fairLine,
  xFormat,
  yFormat,
  sizeLabel = 'Spend',
  sizeFormat = money,
  height = 332,
  ...frame
}: BubbleChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => setMeasuredWidth(Math.floor(el.clientWidth));
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const hasUnlabeledPoints = useMemo(() => {
    if (points.length === 0 || measuredWidth <= 0) return false;
    const probe = buildBubbleChartDrawing(measuredWidth, height, {
      points,
      xLabel,
      yLabel,
      fairLine,
      xFormat,
      yFormat,
      sizeLabel,
      sizeFormat,
    });
    return probe.unlabeledIndices.length > 0;
  }, [points, measuredWidth, height, xLabel, yLabel, fairLine, xFormat, yFormat, sizeLabel, sizeFormat]);

  return (
    <div ref={containerRef} className="w-full min-w-0">
      <VizFrame
        name="BubbleChart"
        height={height}
        {...frame}
        empty={points.length === 0}
        draw={(width, h) =>
          buildBubbleChartDrawing(width, h, {
            points,
            xLabel,
            yLabel,
            fairLine,
            xFormat,
            yFormat,
            sizeLabel,
            sizeFormat,
            highlightedId,
          })
        }
      />
      {hasUnlabeledPoints ? (
        <BubbleChartLegend
          points={points}
          yFormat={yFormat}
          highlightedId={highlightedId}
          onHighlight={setHighlightedId}
        />
      ) : null}
    </div>
  );
}
