import type { ReactNode } from 'react';
import { VizFrame, type VizBaseProps } from './VizFrame';
import { Note, YAxis, delay, gutter, stagger, yOf } from './parts';
import { labelTicks, maxOf, minOf, niceScale, overlaps, safe, type Rect } from './scale';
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

const TOP = 30;
const FOOT = 38;
const LARGEST = 24;

const exact: Format = (v) => (v > 0 && v < 1 ? 'under 1%' : `${Number(v.toFixed(1))}%`);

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
  ...frame
}: BubbleChartProps) {
  const axisText = (f: Format | undefined) => f ?? ((v: number) => (Number.isInteger(v) ? percent(v) : `${v}%`));
  return (
    <VizFrame
      name="BubbleChart"
      height={332}
      {...frame}
      empty={points.length === 0}
      draw={(width, height) => {
        const xs = points.map((p) => safe(p.x));
        const ys = points.map((p) => safe(p.y));
        const sizes = points.map((p) => Math.max(0, safe(p.size)));
        const biggest = maxOf(sizes);
        const dense = points.length > 6;
        const maxR = dense ? 20 : LARGEST;
        const small = points.some((p) => p.icon) ? (dense ? 10 : 11) : 7;
        const radius = (i: number) => (biggest > 0 ? small + (maxR - small) * Math.sqrt(sizes[i] / biggest) : 12);

        const yScale = niceScale(minOf(ys), maxOf(ys), { count: 4 });
        const ticks = labelTicks(yScale, axisText(yFormat));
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
          b.x >= left && b.x + b.w <= width && b.y >= 0 && b.y + b.h <= bottom && !taken.some((t) => overlaps(t, b, 3)) && !boxes.some((o, k) => k !== self && overlaps(o, b, 2));

        // The line of equal shares, cut to the part that is visible.
        const from = Math.max(xScale.min, yScale.min);
        const to = Math.min(xScale.max, yScale.max);
        const line = fairLine && to > from ? { x1: at(from), y1: y(from), x2: at(to), y2: y(to) } : null;
        const lineText = typeof fairLine === 'string' ? fairLine : 'Fair share line';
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

        // The clearest outliers get their name where it covers nothing and stays clear of the fair share line.
        const names: Array<{ i: number; x: number; y: number; text: string }> = [];
        const maxNames = width < 420 ? 1 : 2;
        const lineClear = (b: Rect) => {
          if (!line) return true;
          const dx = line.x2 - line.x1 || 1;
          const slope = (line.y2 - line.y1) / dx;
          for (const px of [b.x, b.x + b.w / 2, b.x + b.w]) {
            if (px < Math.min(line.x1, line.x2) - 4 || px > Math.max(line.x1, line.x2) + 4) continue;
            const ly = line.y1 + slope * (px - line.x1);
            if (ly >= b.y - 6 && ly <= b.y + b.h + 6) return false;
          }
          return true;
        };
        const order = points
          .map((_, i) => i)
          .sort((a, b) => Math.abs(ys[b] - xs[b]) - Math.abs(ys[a] - xs[a]) || spots[b].r - spots[a].r);
        for (const i of order.slice(0, 6)) {
          if (names.length >= maxNames) break;
          // Skip bubbles tightly clustered near the fair share line unless they are the largest bubble.
          if (names.length > 0 && Math.abs(ys[i] - xs[i]) < 6) continue;
          const s = spots[i];
          const text = fit(points[i].label, 190, 600);
          const w = textWidth(text, 600);
          const spot = [
            { x: s.x - s.r - 8 - w, y: s.y + 4 },
            { x: s.x + s.r + 8, y: s.y + 4 },
            { x: s.x - w / 2, y: s.y - s.r - 7 },
            { x: s.x - w / 2, y: s.y + s.r + 16 },
          ].find((c) => {
            const box = { x: c.x, y: c.y - 12, w, h: 15 };
            return clear(box, i) && lineClear(box);
          });
          if (!spot) continue;
          taken.push({ x: spot.x, y: spot.y - 12, w, h: 15 });
          names.push({ i, text, ...spot });
        }

        const byX = points.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
        const drawn = points.map((_, i) => i).sort((a, b) => spots[b].r - spots[a].r);
        return {
          count: points.length,
          start: byX.indexOf(order[0]),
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
            return <circle cx={s.x} cy={s.y} r={s.r + 2} fill="none" stroke={points[byX[k]].color ?? 'var(--viz-1)'} strokeWidth={2.5} />;
          },
          svg: (
            <>
              <YAxis ticks={ticks} y={y} left={left} right={right} />
              <text x={0} y={11} className="fill-muted text-caption">
                {fit(yLabel, width)}
              </text>
              {placeLabels(labelTicks(xScale, axisText(xFormat)).map((t, i) => ({ key: i, x: at(t.value), text: t.text })), left - 10, width).map((l) => (
                <text key={l.key} x={l.x} y={bottom + 17} textAnchor="middle" className="fill-muted text-caption">
                  {l.text}
                </text>
              ))}
              <text x={(left + right) / 2} y={height - 3} textAnchor="middle" className="fill-muted text-caption">
                {fit(xLabel, right - left)}
              </text>
              {line && <line className="viz-fade stroke-muted" {...line} strokeWidth={1.5} strokeDasharray="4 4" />}
              {drawn.map((i, k) => (
                <g key={points[i].id} className="viz-fade" style={delay(150 + stagger(k, drawn.length, 50, 450))}>
                  <circle cx={spots[i].x} cy={spots[i].y} r={spots[i].r} fill={points[i].color ?? 'var(--viz-1)'} fillOpacity={0.16} stroke={points[i].color ?? 'var(--viz-1)'} strokeWidth={1.5} />
                </g>
              ))}
              {lineNote && (
                <text x={lineNote.x} y={lineNote.y} className="viz-halo viz-fade fill-muted text-caption">
                  {lineText}
                </text>
              )}
              {names.map((nm) => (
                <g key={nm.i} className="viz-fade">
                  <Note x={nm.x} y={nm.y} anchor="start">
                    {nm.text}
                  </Note>
                </g>
              ))}
            </>
          ),
          html: drawn.map(
            (i, k) =>
              points[i].icon && (
                <span
                  key={points[i].id}
                  aria-hidden="true"
                  className="viz-fade pointer-events-none absolute grid size-4 -translate-x-1/2 -translate-y-1/2 place-items-center"
                  style={{ left: spots[i].x, top: spots[i].y, ...delay(150 + stagger(k, drawn.length, 50, 450)) }}
                >
                  {points[i].icon}
                </span>
              ),
          ),
        };
      }}
    />
  );
}
