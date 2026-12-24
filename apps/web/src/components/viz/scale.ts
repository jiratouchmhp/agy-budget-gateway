/** Pure geometry behind the charts: scales, curves, tiles. Nothing here touches React or the page. */

export interface Scale {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

export type Pt = [x: number, y: number];

const EPS = 1e-9;

/** Drops NaN, infinity and missing values, so one bad number cannot break a drawing. */
export const safe = (v: number | null | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export const total = (values: readonly number[]): number => values.reduce((a, b) => a + safe(b), 0);

/** Largest and smallest without spreading into arguments, which fails on very long lists. */
export const maxOf = (values: readonly (number | null | undefined)[], from = 0): number =>
  values.reduce<number>((a, b) => Math.max(a, safe(b)), from);
export const minOf = (values: readonly (number | null | undefined)[], from = 0): number =>
  values.reduce<number>((a, b) => Math.min(a, safe(b)), from);

export interface NiceOptions {
  /** About how many steps to aim for. */
  count?: number;
  /** Counts of people or requests never get half steps. */
  whole?: boolean;
  /** Steps are round after multiplying by this, for example baht per dollar. */
  rate?: number;
  /** Start near the smallest value instead of at zero. */
  tight?: boolean;
}

/** A scale whose steps are round numbers and which always covers `min` to `max`. */
export function niceScale(min: number, max: number, options: NiceOptions = {}): Scale {
  const rate = options.rate && options.rate > 0 ? options.rate : 1;
  const count = options.count ?? 4;
  let lo = safe(min) * rate;
  let hi = safe(max) * rate;
  if (!options.tight) {
    lo = Math.min(0, lo);
    hi = Math.max(0, hi);
  }
  if (hi - lo < 1e-12) {
    if (!options.tight || hi === 0) return { min: 0, max: 1 / rate, step: 1 / rate, ticks: [0] };
    const pad = Math.abs(hi) * 0.1;
    lo -= pad;
    hi += pad;
  }
  const raw = (hi - lo) / count;
  const power = 10 ** Math.floor(Math.log10(raw) + EPS);
  const factors = power >= 0.1 && !(options.whole && power <= 1) ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10];
  let step = (factors.find((f) => f * power >= raw * (1 - EPS)) ?? 10) * power;
  if (options.whole) step = Math.max(1, Math.round(step));
  const first = Math.floor(lo / step + EPS);
  const last = Math.max(first + 1, Math.ceil(hi / step - EPS));
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)) / rate);
  return { min: ticks[0], max: ticks[ticks.length - 1], step: step / rate, ticks };
}

/** Tick labels with repeats removed, in case a formatter rounds two steps to the same text. */
export function labelTicks(scale: Scale, format: (v: number, step: number) => string): Array<{ value: number; text: string }> {
  const seen = new Set<string>();
  return scale.ticks
    .map((value) => ({ value, text: format(value, scale.step) }))
    .filter((t) => !seen.has(t.text) && Boolean(seen.add(t.text)));
}

const f1 = (v: number) => String(Math.round(v * 10) / 10);

/** A smooth line that never rises above or falls below its own points. */
export function smoothPath(points: readonly Pt[]): string {
  const n = points.length;
  if (n === 0) return '';
  if (n < 3) return `M${points.map((p) => `${f1(p[0])} ${f1(p[1])}`).join('L')}`;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1][0] - points[i][0] || EPS;
    slope[i] = (points[i + 1][1] - points[i][1]) / dx[i];
  }
  const tangent: number[] = [slope[0]];
  for (let i = 1; i < n - 1; i++) {
    tangent[i] =
      slope[i - 1] * slope[i] <= 0
        ? 0
        : (3 * (dx[i - 1] + dx[i])) /
          ((2 * dx[i] + dx[i - 1]) / slope[i - 1] + (dx[i] + 2 * dx[i - 1]) / slope[i]);
  }
  tangent[n - 1] = slope[n - 2];
  let d = `M${f1(points[0][0])} ${f1(points[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    d += `C${f1(x0 + h)} ${f1(y0 + tangent[i] * h)} ${f1(x1 - h)} ${f1(y1 - tangent[i + 1] * h)} ${f1(x1)} ${f1(y1)}`;
  }
  return d;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const inside = (r: Rect, x: number, y: number): boolean =>
  x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

export const overlaps = (a: Rect, b: Rect, gap = 0): boolean =>
  a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

/** Splits a rectangle into tiles whose area follows `value`, keeping each tile as square as it can. */
export function squarify<T extends { value: number }>(items: readonly T[], area: Rect): Array<{ item: T; rect: Rect }> {
  const queue = items.filter((i) => safe(i.value) > 0).sort((a, b) => b.value - a.value);
  const sum = total(queue.map((i) => i.value));
  if (sum <= 0 || area.w <= 0 || area.h <= 0) return [];
  const perUnit = (area.w * area.h) / sum;
  let { x, y, w, h } = area;
  const out: Array<{ item: T; rect: Rect }> = [];
  // Rows run across unless the space is clearly wide, because text needs width more than height.
  const wide = () => w >= h * 1.7;
  const worst = (row: readonly T[], side: number) => {
    const areas = row.map((i) => i.value * perUnit);
    const s = total(areas);
    return Math.max((side * side * maxOf(areas)) / (s * s), (s * s) / (side * side * minOf(areas, Infinity)));
  };
  const place = (row: readonly T[]) => {
    const s = total(row.map((i) => i.value * perUnit));
    if (wide()) {
      const cw = s / h;
      let top = y;
      for (const item of row) {
        const ch = (item.value * perUnit) / cw;
        out.push({ item, rect: { x, y: top, w: cw, h: ch } });
        top += ch;
      }
      x += cw;
      w = Math.max(EPS, w - cw);
    } else {
      const ch = s / w;
      let left = x;
      for (const item of row) {
        const cw = (item.value * perUnit) / ch;
        out.push({ item, rect: { x: left, y, w: cw, h: ch } });
        left += cw;
      }
      y += ch;
      h = Math.max(EPS, h - ch);
    }
  };
  let row: T[] = [];
  for (const item of queue) {
    const side = wide() ? h : w;
    if (row.length > 0 && worst([...row, item], side) > worst(row, side)) {
      place(row);
      row = [];
    }
    row.push(item);
  }
  if (row.length > 0) place(row);
  return out;
}

/** Colour step 1 to 5 for a grid cell, or 0 for nothing. */
export const heatLevel = (value: number, max: number): number =>
  value <= 0 || max <= 0 ? 0 : clamp(Math.ceil((5 * value) / max), 1, 5);

const ROUND = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
/** The nearest easy-to-say number at or below, and at or above. */
export function roundBelow(v: number): number {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v) + EPS);
  return Number(([...ROUND].reverse().find((f) => f * p <= v * (1 + EPS))! * p).toPrecision(6));
}
export function roundAbove(v: number): number {
  if (v <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(v) + EPS);
  return Number((ROUND.find((f) => f * p >= v * (1 - EPS))! * p).toPrecision(6));
}
