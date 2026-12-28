import { type ReactNode } from 'react';
import type { HoverRow } from './HoverCard';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { YAxis, delay, gutter, stagger } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, overlaps, safe, type Rect } from './scale';
import { fit, placeLabels, textWidth, type Format } from './text';

export interface SeriesPathPoint {
  id: string;
  /** A word or two next to the dot, for example "Medium". Leave empty when the line label says it all. */
  label: string;
  x: number;
  y: number;
  /** Extra rows in the hover card and in the table. */
  detail?: HoverRow[];
  /** Draws a ring around the dot, for the one that matters most. */
  ring?: boolean;
}

export interface PathSeries {
  id: string;
  label: string;
  color: string;
  /** Next to the line's name, 14 pixels, for example a vendor logo. */
  icon?: ReactNode;
  /** Joined in the order given. */
  points: readonly SeriesPathPoint[];
}

export type AxisKind = 'value' | 'percent';
export type BetterSide = 'lower' | 'higher';

export interface PathFrontier {
  /** Which side of each axis is better. */
  x: BetterSide;
  y: BetterSide;
  /** What the shaded band means. */
  label?: string;
}

export interface SeriesPathChartProps extends VizBaseProps {
  series: readonly PathSeries[];
  xLabel: string;
  yLabel: string;
  xFormat: Format;
  yFormat?: Format;
  xTickFormat?: Format;
  /** A percent axis stays between 0 and 100. */
  xKind?: AxisKind;
  yKind?: AxisKind;
  /** `log` gives equal room to 1 to 10 and 10 to 100. Falls back to linear when a value is zero or less. */
  xScale?: 'linear' | 'log';
  /** The same for the vertical axis. */
  yScale?: 'linear' | 'log';
  /** Round numbers for a log axis whose units are not decimal, for example seconds and minutes. */
  xTicks?: readonly number[];
  /** Fixed ends for a linear axis, for example the days of a month. Uses `xTicks` when given. */
  xRange?: readonly [from: number, to: number];
  /** `ends` draws only the last dot of each line and the ringed ones. Every point can still be read. */
  dots?: 'all' | 'ends';
  /** Hide the small label on each dot when the axis already says it. The reading and the table keep it. */
  dotLabels?: boolean;
  /** Names a dashed line where both axes have the same value. Only for two percent axes. */
  equalLine?: string;
  /** Shades the points that no other point beats on both axes. */
  frontier?: PathFrontier;
  /** Column heads for the table. */
  seriesHead?: string;
  pointHead?: string;
}

export interface PlacedText {
  id: string;
  text: string;
  /** Middle of the text. */
  x: number;
  /** Baseline. */
  y: number;
  box: Rect;
  leader: { x1: number; y1: number; x2: number; y2: number } | null;
}

export interface SeriesPathDrawing extends VizDrawing {
  seriesLabels: PlacedText[];
  pointLabels: PlacedText[];
  /** Lines whose name did not fit in the drawing. They are named under the axis instead. */
  namedBelow: string[];
  yTicks: number[];
  spots: Array<{ x: number; y: number; r: number }>;
  frontierIds: string[];
}

const TOP = 34;
const FOOT = 40;
const R = 5;
const RING = 4;
const TEXT_H = 14;
const BELOW_ROW = 18;
const ICON = 18;

const readable = (color: string) => `color-mix(in srgb, ${color} 74%, var(--ink))`;
const pct: Format = (v) => `${Math.round(v)}%`;

interface Seg {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Does the segment touch the rectangle? */
function crosses(s: Seg, r: Rect): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  for (const [p, q] of [
    [-dx, s.x1 - r.x],
    [dx, r.x + r.w - s.x1],
    [-dy, s.y1 - r.y],
    [dy, r.y + r.h - s.y1],
  ]) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

/** Points that no other point beats on both axes, from left to right. */
export function frontierOf<T extends { x: number; y: number }>(points: readonly T[], better: Pick<PathFrontier, 'x' | 'y'>): T[] {
  const sx = better.x === 'lower' ? -1 : 1;
  const sy = better.y === 'lower' ? -1 : 1;
  const beats = (a: T, b: T) => {
    const dx = (a.x - b.x) * sx;
    const dy = (a.y - b.y) * sy;
    return dx >= 0 && dy >= 0 && (dx > 0 || dy > 0);
  };
  return points.filter((p) => !points.some((o) => o !== p && beats(o, p))).sort((a, b) => a.x - b.x || a.y - b.y);
}

function xAxis(
  values: readonly number[],
  kind: AxisKind,
  wanted: 'linear' | 'log',
  width: number,
  xTicks?: readonly number[],
  xRange?: readonly [number, number],
) {
  if (xRange && wanted === 'linear' && xRange[1] > xRange[0]) {
    const [from, to] = xRange;
    const ticks = (xTicks ?? niceScale(from, to, { tight: true, count: 5 }).ticks).filter((v) => v >= from && v <= to);
    return { ticks, step: 0, min: from, max: to, share: (v: number) => (clamp(v, from, to) - from) / (to - from) };
  }
  const low = minOf(values, Infinity);
  const high = maxOf(values, -Infinity);
  const steps = width < 420 ? 3 : 5;
  if (wanted === 'log' && kind === 'value' && low > 0) {
    const spread = high / low < 1.2 ? 1.6 : 1.3;
    const lo = low / spread;
    const hi = high * spread;
    let ticks: number[] = [];
    if (xTicks) ticks = xTicks.filter((v) => v >= lo && v <= hi);
    else {
      for (let k = Math.floor(Math.log10(lo)); k <= Math.ceil(Math.log10(hi)); k++) {
        for (const f of hi / lo > 2000 ? [1] : [1, 2, 5]) {
          const v = Number((f * 10 ** k).toPrecision(6));
          if (v >= lo && v <= hi) ticks.push(v);
        }
      }
    }
    if (ticks.length < 2) ticks = niceScale(lo, hi, { tight: true, count: 3 }).ticks.filter((v) => v >= lo && v <= hi);
    const span = Math.log(hi / lo);
    return { ticks, step: 0, min: lo, max: hi, share: (v: number) => Math.log(clamp(v, lo, hi) / lo) / span };
  }
  const limit = kind === 'percent' ? 100 : Infinity;
  const close = low > high * 0.4;
  const pad = close ? Math.max((high - low) * 0.15, high * 0.02) : 0;
  const scale = niceScale(close ? low - pad : Math.min(0, low), Math.min(limit, high + (close ? pad : high * 0.08)), {
    tight: close,
    count: steps,
  });
  return {
    ticks: scale.ticks.filter((v) => v <= limit),
    step: scale.step,
    min: scale.min,
    max: Math.min(limit, scale.max),
    share: (v: number) => (clamp(v, scale.min, scale.max) - scale.min) / (scale.max - scale.min || 1),
  };
}

/** Pure geometry behind SeriesPathChart, exported for unit tests. */
export function buildSeriesPathDrawing(
  width: number,
  height: number,
  {
    series,
    xLabel,
    yLabel,
    xFormat,
    yFormat,
    xTickFormat,
    xKind = 'value',
    yKind = 'percent',
    xScale = 'linear',
    yScale: yWanted = 'linear',
    xTicks,
    xRange,
    dots = 'all',
    dotLabels = true,
    equalLine,
    frontier,
  }: Omit<SeriesPathChartProps, keyof VizBaseProps>,
): SeriesPathDrawing {
  const writeY = yFormat ?? pct;
  const flat = series.flatMap((s, si) => s.points.map((p, pi) => ({ s, si, p, pi, x: safe(p.x), y: safe(p.y) })));
  const ys = flat.map((f) => f.y);
  // A percent axis covers at least 32 points, so a small difference never looks large.
  const spread = yKind === 'percent' ? 32 : 0;
  const lowY = Math.min(minOf(ys, Infinity), maxOf(ys, -Infinity) - spread);
  const highY = Math.max(maxOf(ys, -Infinity), minOf(ys, Infinity) + spread);
  const yPad = yKind === 'percent' ? 8 : Math.max((highY - lowY) * 0.12, Math.abs(highY) * 0.02);
  const cap = yKind === 'percent' ? 100 : Infinity;
  const base = yKind === 'percent' || lowY >= 0 ? 0 : -Infinity;
  const yScale = niceScale(Math.max(base, Math.min(cap, lowY) - yPad), Math.min(cap, highY + yPad), {
    tight: true,
    count: clamp(Math.round(height / 52), 3, 7),
  });
  const logY = yWanted === 'log' && yKind === 'value' && minOf(ys, Infinity) > 0 ? xAxis(ys, 'value', 'log', width) : null;
  const yTickList = labelTicks(logY ? { ...yScale, ticks: logY.ticks } : yScale, writeY).filter((t) => t.value <= cap + 1e-9);
  const yMax = Math.min(cap, yScale.max);

  const left = gutter(yTickList);
  const right = width - 6;
  const bottom = height - FOOT;
  const axis = xAxis(flat.map((f) => f.x), xKind, xScale, width, xTicks, xRange);
  const atX = (v: number) => left + 12 + (right - left - 26) * axis.share(v);
  const atY = (v: number) =>
    logY
      ? bottom - logY.share(v) * (bottom - TOP)
      : bottom - ((clamp(v, yScale.min, yMax) - yScale.min) / (yMax - yScale.min || 1)) * (bottom - TOP);

  // Dots in the same place become rings inside each other, so every colour stays visible.
  const centres = flat.map((f) => ({ x: atX(f.x), y: atY(f.y) }));
  const together = centres.map((c) => centres.flatMap((o, k) => (Math.hypot(o.x - c.x, o.y - c.y) < 4 ? [k] : [])));
  const spots = centres.map((c, i) => ({ ...c, r: R + (together[i].length - 1 - together[i].indexOf(i)) * 3.5 }));
  const isLast = (i: number) => i === flat.length - 1 || flat[i + 1].si !== flat[i].si;
  const drawn = (i: number) => dots === 'all' || isLast(i) || Boolean(flat[i].p.ring);
  const boxes: Rect[] = spots.map((s, i) => {
    if (!drawn(i)) return { x: s.x, y: s.y, w: 0, h: 0 };
    const r = s.r + (flat[i].p.ring ? RING + 2 : 1);
    return { x: s.x - r, y: s.y - r, w: r * 2, h: r * 2 };
  });
  const segs: Seg[] = [];
  for (let i = 1; i < flat.length; i++) {
    if (flat[i].si === flat[i - 1].si) {
      segs.push({ x1: spots[i - 1].x, y1: spots[i - 1].y, x2: spots[i].x, y2: spots[i].y });
    }
  }

  const taken: Rect[] = [];
  const same = [Math.max(axis.min, yScale.min), Math.min(axis.max, yMax)];
  const equal =
    equalLine && xKind === 'percent' && yKind === 'percent' && same[1] > same[0]
      ? { x1: atX(same[0]), y1: atY(same[0]), x2: atX(same[1]), y2: atY(same[1]) }
      : null;
  const free = (b: Rect) =>
    b.x >= left + 1 &&
    b.x + b.w <= width - 1 &&
    b.y >= 16 &&
    b.y + b.h <= bottom + 2 &&
    !taken.some((t) => overlaps(t, b, 2)) &&
    !boxes.some((o) => overlaps(o, b, 1));
  const cuts = (b: Rect) => segs.filter((s) => crosses(s, b)).length;
  if (equal) segs.push(equal);
  const boxAt = (cx: number, baseline: number, w: number): Rect => ({ x: cx - w / 2, y: baseline - 11, w, h: TEXT_H });

  /** The free place that cuts the fewest lines. Earlier places win when they are equally good. */
  const best = (places: ReadonlyArray<readonly [number, number]>, w: number, extra: (b: Rect) => number = () => 0) => {
    let found: { x: number; y: number; box: Rect } | null = null;
    let least = Infinity;
    places.forEach(([x, y], rank) => {
      const box = boxAt(x, y, w);
      if (!free(box)) return;
      const cost = cuts(box) * 3 + rank * 0.5 + extra(box);
      if (cost < least) [found, least] = [{ x, y, box }, cost];
    });
    return found as { x: number; y: number; box: Rect } | null;
  };

  const gapTo = (b: Rect, s: { x: number; y: number }) =>
    Math.hypot(clamp(s.x, b.x, b.x + b.w) - s.x, clamp(s.y, b.y, b.y + b.h) - s.y);
  /** A name must sit closer to its own dots than to those of another line. */
  const astray = (si: number) => (b: Rect) => {
    const nearest = (own: boolean) =>
      Math.min(...spots.map((s, i) => ((flat[i].si === si) === own ? gapTo(b, s) : Infinity)));
    return nearest(true) > nearest(false) ? 12 : 0;
  };

  /** Beside another dot, a label reads as if it belonged to that one. */
  const besideOther = (i: number) => (b: Rect) =>
    spots.some((s, k) => k !== i && drawn(k) && gapTo(b, s) < gapTo(b, spots[i]) + 12) ? 4 : 0;

  const pointLabels: PlacedText[] = [];
  const labelPoint = (i: number) => {
    const { s, p } = flat[i];
    if (!dotLabels || !p.label || p.label === s.label || !drawn(i)) return;
    const text = fit(p.label, 90, p.ring ? 700 : 500);
    const w = textWidth(text, p.ring ? 700 : 500);
    const { x, y } = spots[i];
    const r = spots[i].r + (p.ring ? RING : 0);
    const spot = best(
      [
        [x, y - r - 6],
        [x, y + r + 15],
        [x - w * 0.3, y - r - 6],
        [x + w * 0.3, y + r + 15],
        [x + r + 6 + w / 2, y + 4],
        [x - r - 6 - w / 2, y + 4],
        [x + w * 0.5 + 4, y - r - 4],
        [x - w * 0.5 - 4, y - r - 4],
        [x + w * 0.5 + 4, y + r + 13],
        [x - w * 0.5 - 4, y + r + 13],
      ],
      w,
      besideOther(i),
    );
    if (!spot) return;
    taken.push(spot.box);
    pointLabels.push({ id: `${s.id}:${p.id}`, text, ...spot, leader: null });
  };

  const lastOf = series.map((s) => flat.findLastIndex((f) => f.s === s));
  const order = [
    ...flat.flatMap((f, i) => (f.p.ring ? [i] : [])),
    ...lastOf.filter((i) => i >= 0 && !flat[i].p.ring),
  ];
  order.forEach(labelPoint);

  const seriesLabels: PlacedText[] = [];
  const namedBelow: string[] = [];
  series.forEach((s, si) => {
    if (lastOf[si] < 0) return;
    const extra = s.icon ? ICON : 0;
    const text = fit(s.label, Math.min(width < 420 ? 118 : 190, right - left - 20) - extra, 700);
    const w = textWidth(text, 700) + extra;
    const own = flat.flatMap((f, i) => (f.si === si ? [i] : [])).reverse();
    const inX = (x: number) => clamp(x, left + 2 + w / 2, width - 2 - w / 2);
    const near = own.flatMap((i): Array<[number, number]> => {
      const { x, y, r } = spots[i];
      return [
        [x + r + 7 + w / 2, y + 4],
        [inX(x), y - r - 8],
        [inX(x), y + r + 17],
        [inX(x), y - r - 24],
        [inX(x), y + r + 33],
        [inX(x - w * 0.4), y - r - 10],
        [inX(x - w * 0.4), y + r + 19],
        [x - r - 7 - w / 2, y + 4],
      ];
    });
    // Labels near the end of the line first, then further back along it.
    let spot = best(near, w, astray(si));
    if (!spot) {
      const end = spots[own[0]];
      const grid: Array<[number, number]> = [];
      for (let y = 28; y <= bottom - 2; y += 9) {
        for (let x = left + 2 + w / 2; x <= width - 2 - w / 2; x += 14) grid.push([x, y]);
      }
      const away = ([x, y]: [number, number]) =>
        Math.hypot(x - end.x, (y - end.y) * 1.4) + astray(si)(boxAt(x, y, w)) * 4;
      const close = grid.filter(([x, y]) => free(boxAt(x, y, w))).sort((a, b) => away(a) - away(b))[0];
      if (close) spot = { x: close[0], y: close[1], box: boxAt(close[0], close[1], w) };
    }
    if (!spot) {
      namedBelow.push(s.id);
      return;
    }
    taken.push(spot.box);
    const b = spot.box;
    const nearest = own
      .map((i) => {
        const tx = clamp(spots[i].x, b.x, b.x + b.w);
        const ty = clamp(spots[i].y, b.y, b.y + b.h);
        return { i, tx, ty, d: Math.hypot(tx - spots[i].x, ty - spots[i].y) };
      })
      .sort((a, c) => a.d - c.d)[0];
    const from = spots[nearest.i];
    const gap = nearest.d - from.r;
    const ux = (nearest.tx - from.x) / (nearest.d || 1);
    const uy = (nearest.ty - from.y) / (nearest.d || 1);
    seriesLabels.push({
      id: s.id,
      text,
      ...spot,
      leader:
        gap > 26
          ? {
              x1: from.x + ux * (from.r + 3),
              y1: from.y + uy * (from.r + 3),
              x2: nearest.tx - ux * 3,
              y2: nearest.ty - uy * 3,
            }
          : null,
    });
  });
  flat.forEach((_, i) => {
    if (!order.includes(i)) labelPoint(i);
  });

  // The dashed line is named wherever there is room left along it.
  const equalNote = equal
    ? [0.92, 0.78, 0.64, 0.5, 0.36, 0.22]
        .flatMap((t) => [-1, 1].map((side) => ({ t, side })))
        .map(({ t, side }) => {
          const w = textWidth(equalLine ?? '', 400);
          const x = equal.x1 + (equal.x2 - equal.x1) * t + side * (w / 2 + 10);
          const y = equal.y1 + (equal.y2 - equal.y1) * t + (side > 0 ? 14 : -4);
          return { x, y, box: boxAt(x, y, w) };
        })
        .find((o) => free(o.box) && cuts(o.box) === 0)
    : undefined;

  // Names that did not fit go in rows under the axis.
  const rows: Array<{ s: PathSeries; x: number; row: number; text: string }> = [];
  let rowX = left;
  let row = 0;
  for (const id of namedBelow) {
    const s = series.find((one) => one.id === id)!;
    const text = fit(s.label, width - left - 18, 600);
    const w = textWidth(text, 600) + 32;
    if (rowX > left && rowX + w > width) {
      row += 1;
      rowX = left;
    }
    rows.push({ s, x: rowX, row, text });
    rowX += w;
  }

  const band = frontier ? frontierOf(flat, frontier) : [];
  const bandPath = band.map((f) => spots[flat.indexOf(f)]).map((s) => `${s.x.toFixed(1)} ${s.y.toFixed(1)}`);
  const bySize = flat.map((_, i) => i).filter(drawn).sort((a, b) => spots[b].r - spots[a].r);
  const seriesOf = new Map(series.map((s) => [s.id, s]));

  return {
    seriesLabels,
    pointLabels,
    namedBelow,
    yTicks: yTickList.map((t) => t.value),
    spots,
    frontierIds: band.map((f) => `${f.s.id}:${f.p.id}`),
    height: height + (rows.length > 0 ? (row + 1) * BELOW_ROW + 4 : 0),
    count: flat.length,
    start: Math.max(0, flat.findIndex((f) => f.p.ring)),
    hit: (px, py) => {
      let found = -1;
      let least = 24;
      spots.forEach((s, i) => {
        const d = Math.hypot(s.x - px, s.y - py);
        if (d < least) [found, least] = [i, d];
      });
      return found < 0 ? null : found;
    },
    move: (i, key) => {
      if (key === 'ArrowLeft') return i - 1;
      if (key === 'ArrowRight') return i + 1;
      const next = flat[i].si + (key === 'ArrowDown' ? 1 : -1);
      const row = flat.flatMap((f, k) => (f.si === next ? [k] : []));
      return row.length === 0 ? i : row[Math.min(flat[i].pi, row.length - 1)];
    },
    point: (i) => {
      const { s, p, x, y } = flat[i];
      const name = (k: number) => [flat[k].s.label, flat[k].p.label].filter((t, n, all) => t && all.indexOf(t) === n).join(' · ');
      const others = together[i].filter((k) => k !== i);
      return {
        x: spots[i].x,
        y: spots[i].y - spots[i].r,
        title: name(i),
        rows: [
          { label: yLabel, value: writeY(y), color: s.color },
          { label: xLabel, value: xFormat(x) },
          ...(p.detail ?? []),
        ],
        note: others.length > 0 ? `Same place: ${others.map(name).join(', ')}` : undefined,
      };
    },
    mark: (i) => (
      <circle
        cx={spots[i].x}
        cy={spots[i].y}
        r={spots[i].r + 3}
        fill="none"
        stroke={flat[i].s.color}
        strokeOpacity={0.45}
        strokeWidth={4}
      />
    ),
    svg: (
      <>
        <YAxis ticks={yTickList} y={atY} left={left} right={right} />
        <text x={0} y={11} className="fill-muted text-caption">
          {fit(yLabel, width)}
        </text>
        {placeLabels(
          axis.ticks.map((v, i) => ({ key: i, x: atX(v), text: (xTickFormat ?? xFormat)(v) })),
          left - 6,
          width,
        ).map((l) => (
          <text key={l.key} x={l.x} y={bottom + 18} textAnchor="middle" className="fill-muted text-caption">
            {l.text}
          </text>
        ))}
        <text x={(left + right) / 2} y={height - 4} textAnchor="middle" className="fill-muted text-caption">
          {fit(xLabel, right - left)}
        </text>
        {equal && (
          <line {...equal} data-equal-line="" className="viz-fade stroke-line-strong" strokeWidth={1.25} strokeDasharray="4 4" />
        )}
        {equalNote && (
          <text x={equalNote.x} y={equalNote.y} textAnchor="middle" className="viz-halo viz-fade fill-muted text-caption">
            {equalLine}
          </text>
        )}
        {bandPath.length > 0 && (
          <path
            data-frontier=""
            className="viz-fade"
            d={`M${bandPath.join('L')}${bandPath.length === 1 ? `L${bandPath[0]}` : ''}`}
            fill="none"
            stroke="var(--good-fill)"
            strokeOpacity={0.17}
            strokeWidth={16}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {series.map((s, si) => {
          const own = spots.filter((_, i) => flat[i].si === si);
          if (own.length < 2) return null;
          return (
            <g key={s.id} className="viz-reveal" style={delay(stagger(si, series.length, 90, 300))}>
              <path
                d={`M${own.map((o) => `${o.x.toFixed(1)} ${o.y.toFixed(1)}`).join('L')}`}
                fill="none"
                stroke={s.color}
                strokeWidth={series.length > 5 ? 2 : 2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}
        {bySize.map((i) => (
          <g key={`${flat[i].s.id}:${flat[i].p.id}`} className="viz-fade" style={delay(220 + stagger(i, flat.length, 45, 420))}>
            <circle cx={spots[i].x} cy={spots[i].y} r={spots[i].r} fill={flat[i].s.color} className="stroke-card" strokeWidth={1.5} />
            {flat[i].p.ring && (
              <circle cx={spots[i].x} cy={spots[i].y} r={spots[i].r + RING} fill="none" stroke={flat[i].s.color} strokeWidth={2} />
            )}
          </g>
        ))}
        {pointLabels.map((l) => {
          const strong = flat.some((f) => f.p.ring && `${f.s.id}:${f.p.id}` === l.id);
          return (
            <text
              key={l.id}
              x={l.x}
              y={l.y}
              textAnchor="middle"
              className={`viz-halo viz-fade text-caption ${strong ? 'fill-secondary-ink font-bold' : 'fill-mid font-medium'}`}
            >
              {l.text}
            </text>
          );
        })}
        {seriesLabels.map((l) => {
          const s = seriesOf.get(l.id)!;
          return (
            <g key={l.id} className="viz-fade">
              {l.leader && <line {...l.leader} className="stroke-line-strong" strokeWidth={1} strokeDasharray="2 2" />}
              <text
                x={l.x + (s.icon ? ICON / 2 : 0)}
                y={l.y}
                textAnchor="middle"
                className="viz-halo text-caption font-bold"
                style={{ fill: readable(s.color) }}
              >
                {l.text}
              </text>
            </g>
          );
        })}
        {rows.map((r) => (
          <g key={r.s.id} transform={`translate(${r.x} ${height + 14 + r.row * BELOW_ROW})`}>
            <circle cx={5} cy={-4} r={4.5} fill={r.s.color} />
            <text x={15} y={0} className="fill-mid text-caption font-semibold">
              {r.text}
            </text>
          </g>
        ))}
      </>
    ),
    html: seriesLabels.map((l) => {
      const icon = seriesOf.get(l.id)?.icon;
      return icon ? (
        <span
          key={l.id}
          aria-hidden="true"
          className="viz-fade pointer-events-none absolute grid size-3.5 place-items-center"
          style={{ left: l.box.x, top: l.box.y }}
        >
          {icon}
        </span>
      ) : null;
    }),
  };
}

function tableOf({
  series,
  xLabel,
  yLabel,
  xFormat,
  yFormat = pct,
  seriesHead = 'Name',
  pointHead = 'Step',
}: SeriesPathChartProps): VizTable {
  const points = series.flatMap((s) => s.points.map((p) => ({ s, p })));
  const withStep = points.some(({ s, p }) => p.label && p.label !== s.label);
  const extra = [...new Set(points.flatMap(({ p }) => (p.detail ?? []).map((d) => d.label)))];
  return {
    columns: [
      seriesHead,
      ...(withStep ? [{ label: pointHead, align: 'left' as const }] : []),
      yLabel,
      xLabel,
      ...extra,
    ],
    rows: points.map(({ s, p }) => [
      s.label,
      ...(withStep ? [p.label || '—'] : []),
      yFormat(safe(p.y)),
      xFormat(safe(p.x)),
      ...extra.map((label) => p.detail?.find((d) => d.label === label)?.value ?? '—'),
    ]),
  };
}

/**
 * Lines through a few named steps, for example one model at each effort level, on two measures at once.
 * Every line carries its own name, so there is no legend.
 */
export function SeriesPathChart(props: SeriesPathChartProps) {
  const { label, height = 372, table, header, className, testId, frontier, ...rest } = props;
  const series = props.series.filter((s) => s.points.length > 0);
  const note =
    frontier?.label && series.length > 0 ? (
      <p className="flex items-center gap-2 text-small text-muted">
        <span aria-hidden="true" className="h-2.5 w-6 shrink-0 rounded-full bg-good-fill/20" />
        {frontier.label}
      </p>
    ) : null;
  return (
    <VizFrame
      name="SeriesPathChart"
      label={label}
      height={height}
      table={series.length > 0 ? (table ?? tableOf({ ...props, series })) : undefined}
      header={
        header || note ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {header}
            {note}
          </div>
        ) : undefined
      }
      className={className}
      testId={testId}
      empty={series.length === 0}
      draw={(width, h) => buildSeriesPathDrawing(width, h, { ...rest, series, frontier })}
    />
  );
}
