import { useId } from 'react';
import type { HoverRow } from './HoverCard';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { delay, stagger, svgId } from './parts';
import { clamp, safe } from './scale';
import { fit, textWidth } from './text';

export interface StripDot {
  id: string;
  /** Place on the line: 0 is the left end, 1 the right end. */
  at: number;
  color: string;
  title: string;
  rows: HoverRow[];
  note?: string;
}

export interface StripTick {
  /** Place on the line: 0 is the left end, 1 the right end. */
  at: number;
  label: string;
}

export interface DotStripProps extends Pick<VizBaseProps, 'label' | 'className' | 'testId'> {
  /** Dots that share a place stand on each other, in this order from the bottom. */
  dots: readonly StripDot[];
  /** What the two ends of the line mean. */
  from: string;
  to: string;
  /** Optional scale ticks printed beneath the track (e.g. 0%, 50%, 100%). */
  ticks?: readonly StripTick[];
  onSelect?: (id: string) => void;
}

const EDGE = 4;
/** Keeps the 100% pass tick cleanly clear of near-miss dots that did not pass every check. */
const PASS_GAP = 10;
/** Highest pile, in pixels. A crowd may stand higher, so that its dots stay large enough to see. */
const TALLEST = 92;
const TALLEST_CROWD = 120;
const CROWD = 60;
const FEW = 14;
const SIZES = [8, 6.5, 5.5, 5, 4.5, 4, 3.5, 3, 2.5, 2];
/** Up to this many dots always stand straight above their place. */
const STRAIGHT = 7;

/** Where each dot stands. Dots get smaller, and high piles a little wider, until everything fits. */
export function pileDots(places: readonly number[], width: number): { r: number; base: number; spots: Array<{ x: number; y: number }> } {
  for (const r of SIZES) {
    if (r > 6 && places.length > FEW) continue;
    const last = r === SIZES[SIZES.length - 1];
    const wanted = r * 2 + 1.4;
    const span = Math.max(1, width - EDGE * 2 - PASS_GAP - r * 2);
    const columns = Math.max(3, Math.floor(span / wanted) + 1);
    const step = span / (columns - 1);
    const rows = last ? Infinity : Math.floor((places.length > CROWD ? TALLEST_CROWD : TALLEST) / wanted);
    const reach = Math.max(1, Math.floor((width * 0.07) / step));
    const filled = new Array<number>(columns).fill(0);
    // Keep any dot with p < 1 strictly to the left of the 100% column so near misses never look like 100%.
    const maxCol = places.map((p) => (safe(p) >= 1 - 1e-9 ? columns - 1 : columns - 2));
    const homes = places.map((p, i) => Math.min(maxCol[i], Math.round(clamp(safe(p), 0, 1) * (columns - 1))));
    /** Places in a pile, with the column the dots belong to. */
    const slots = new Map<number, Array<{ column: number; row: number }>>();
    const fits = homes.every((home, i) => {
      const cap = maxCol[i];
      let best = -1;
      let least = Infinity;
      for (let d = 0; d <= reach; d += 1) {
        for (const column of d === 0 ? [home] : [home - d, home + d]) {
          if (column < 0 || column > cap || filled[column] >= rows) continue;
          const cost = d === 0 && filled[column] < STRAIGHT ? -1 : filled[column] + d * 3;
          if (cost < least) [best, least] = [column, cost];
        }
      }
      if (best < 0) return false;
      slots.set(home, [...(slots.get(home) ?? []), { column: best, row: filled[best] }]);
      filled[best] += 1;
      return true;
    });
    if (!fits) continue;
    // From the bottom row up, so that dots of one colour lie next to each other.
    for (const pile of slots.values()) pile.sort((a, b) => b.row - a.row || b.column - a.column);
    const rise = wanted;
    const base = 4 + r + Math.max(2, Math.max(0, ...filled) - 1) * rise;
    return {
      r,
      base,
      spots: homes.map((home) => {
        const { column, row } = slots.get(home)!.pop()!;
        return { x: EDGE + r + column * step, y: base - row * rise };
      }),
    };
  }
  return { r: 0, base: 0, spots: [] };
}

/** Pure geometry behind DotStrip, exported for unit tests. */
export function buildDotStrip(
  width: number,
  { dots, from, to, ticks, onSelect }: Omit<DotStripProps, 'label' | 'className' | 'testId'>,
  gradient = 'dot-strip',
): VizDrawing & { r: number; spots: Array<{ x: number; y: number }>; height: number } {
  const { r, base, spots } = pileDots(dots.map((d) => d.at), width);
  const order = dots.map((_, i) => i).sort((a, b) => spots[a].x - spots[b].x || spots[b].y - spots[a].y);
  const right = textWidth(to);
  const hasTicks = Boolean(ticks && ticks.length > 0);
  const trackStart = EDGE;
  const trackEnd = Math.max(trackStart + 1, width - EDGE);
  const labelY = base + (hasTicks ? 36 : 24);
  return {
    r,
    spots,
    height: base + (hasTicks ? 42 : 32),
    count: dots.length,
    start: 0,
    // The arrow keys go from left to right, whatever order the dots came in.
    point: (n) => {
      const i = order[n];
      return { x: spots[i].x, y: spots[i].y - r, title: dots[i].title, rows: dots[i].rows, note: dots[i].note };
    },
    hit: (x, y) => {
      let found = -1;
      let least = r + 7;
      order.forEach((i, n) => {
        const d = Math.hypot(spots[i].x - x, spots[i].y - y);
        if (d < least) [found, least] = [n, d];
      });
      return found < 0 ? null : found;
    },
    mark: (n) => (
      <circle cx={spots[order[n]].x} cy={spots[order[n]].y} r={r + 1.5} fill="none" className="stroke-secondary-ink" strokeWidth={1.75} />
    ),
    control: onSelect
      ? (n) => {
          const i = order[n];
          return {
            rect: { x: spots[i].x - r - 0.5, y: spots[i].y - r - 0.5, w: r * 2 + 1, h: r * 2 + 1 },
            radius: r + 0.5,
            onSelect: () => onSelect(dots[i].id),
          };
        }
      : undefined,
    svg: (
      <>
        <defs>
          <linearGradient id={gradient} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--line-strong)" />
            <stop offset="0.55" stopColor="var(--line-strong)" />
            <stop offset="1" stopColor="var(--good-fill)" stopOpacity={0.7} />
          </linearGradient>
        </defs>
        <rect x={0} y={base - 3} width={width} height={6} rx={3} fill={`url(#${gradient})`} />
        {hasTicks ? (
          <g className="fill-muted text-caption">
            {ticks!.map((t) => {
              const p = clamp(safe(t.at), 0, 1);
              const x = p >= 1 - 1e-9 ? width - 1 : p <= 1e-9 ? 1 : trackStart + p * (trackEnd - PASS_GAP - trackStart);
              const anchor = p >= 1 - 1e-9 ? 'end' : p <= 1e-9 ? 'start' : 'middle';
              return (
                <g key={t.label}>
                  <line
                    x1={x}
                    x2={x}
                    y1={p >= 1 - 1e-9 ? base - 6 : base + 3}
                    y2={base + 7}
                    className={p >= 1 - 1e-9 ? 'stroke-good-fill' : 'stroke-line-strong'}
                    strokeWidth={p >= 1 - 1e-9 ? 1.5 : 1}
                  />
                  <text x={p >= 1 - 1e-9 ? width : p <= 1e-9 ? 0 : x} y={base + 20} textAnchor={anchor}>
                    {t.label}
                  </text>
                </g>
              );
            })}
          </g>
        ) : null}
        {dots.map((d, i) => (
          <circle
            key={d.id}
            cx={spots[i].x}
            cy={spots[i].y}
            r={r}
            className="viz-fade stroke-card"
            strokeWidth={r > 3 ? 1.5 : 0.75}
            style={{ fill: d.color, ...delay(80 + stagger(i, dots.length, 30, 420)) }}
          />
        ))}
        <text x={0} y={labelY} className="fill-muted text-caption">
          {fit(from, width - right - 16)}
        </text>
        <text x={width} y={labelY} textAnchor="end" className="fill-muted text-caption">
          {to}
        </text>
      </>
    ),
  };
}

/** One dot per item on a line between two ends, for example how close each failed attempt came. */
export function DotStrip({ label, className, testId, ...rest }: DotStripProps) {
  const gradient = `dots-${svgId(useId())}`;
  return (
    <VizFrame
      name="DotStrip"
      label={label}
      height={72}
      className={className}
      testId={testId}
      empty={rest.dots.length === 0}
      draw={(width) => buildDotStrip(width, rest, gradient)}
    />
  );
}
