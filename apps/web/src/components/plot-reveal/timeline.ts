import type { Plot, Rect } from './measure';

/** One knob for overall pace: every delay and duration below is stretched by this. */
export const DEFAULT_TEMPO = 0.72;
export let TEMPO = DEFAULT_TEMPO;
export const setTempo = (tempo: number) => {
  TEMPO = tempo;
};

/** Drafting rhythm, in ms from when the layer mounts (before tempo). */
export const T = {
  guides: 0,
  guideSpread: 220,
  guideDraw: 360,
  blocks: 120,
  blockStep: 75,
  blockDraw: 340,
  frame: 70,
  frameDraw: 440,
  dims: 220,
  items: 220,
  itemStagger: 42,
  draw: 260,
  itemJitter: 200,
  regionReady: 1,
  regionPause: 90,
  detailStep: 20,
  shapeDraw: 240,
  pathDraw: 420,
  jitter: 220,
  lateChance: 0.12,
  late: 280,
  hold: 20,
  resolve: 400,
} as const;

export const HIFI = {
  beat: 240,
  fade: 260,
  surface: 240,
  clear: 220,
  rest: 280,
} as const;

/** Seeded PRNG so the same UI always draws repeatably. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export const ANNOTATION_GAP = 28;
const ANNOTATION_STEP = 17;

export type Stroke = { d: string; t: number; dur: number };
export type Block = Rect & { t: number; dur: number };

export type Schedule = {
  guides: Stroke[];
  blocks: Block[];
  itemAt: number[];
  itemDraw: number[];
  hatchOut: number[];
  detailAt: number[];
  detailDraw: number[];
  rows: Map<number, number>;
  surfaceAt: number;
  revealAt: number[];
  revealDur: number[];
  itemOut: number[];
  guideOut: number[];
  blockOut: number[];
  restAt: number;
  drawnAt: number;
  end: number;
};

export const schedule = (plot: Plot): Schedule => {
  const count = Math.max(1, plot.items.length);
  const order = plot.items
    .map((it, i) => ({ i, key: Math.round(it.y / 8) * 10000 + it.x }))
    .sort((a, b) => a.key - b.key);
  const rank = new Array<number>(count);
  order.forEach(({ i }, r) => {
    rank[i] = r;
  });

  const rand = random(
    Math.round(plot.frame.w * 31 + plot.frame.h * 17 + plot.details.length * 7),
  );
  const { w: W, h: H } = plot.frame;

  const isInside = (a: Rect, b: Rect) =>
    a !== b &&
    a.x >= b.x - 1 &&
    a.y >= b.y - 1 &&
    a.x + a.w <= b.x + b.w + 1 &&
    a.y + a.h <= b.y + b.h + 1;
  const top = plot.items.filter((a) => !plot.items.some((b) => isInside(a, b)));
  const left = Math.min(...plot.items.map((it) => it.x), W * 0.06);
  const right = Math.max(...plot.items.map((it) => it.x + it.w), W * 0.94);
  const bands: Array<{ y0: number; y1: number }> = [];
  [...top]
    .sort((a, b) => a.y - b.y)
    .forEach((it) => {
      const last = bands.at(-1);
      if (last && it.y <= last.y1 + 10) last.y1 = Math.max(last.y1, it.y + it.h);
      else bands.push({ y0: it.y, y1: it.y + it.h });
    });
  const blocks: Block[] = bands.map((b, i) => ({
    x: left - 4,
    y: b.y0 - 4,
    w: right - left + 8,
    h: b.y1 - b.y0 + 8,
    t: T.blocks + i * T.blockStep + rand() * 110,
    dur: T.blockDraw * (0.7 + rand() * 0.6),
  }));

  const ext = 28;
  const uniq = (vals: number[]) =>
    vals.sort((a, b) => a - b).filter((v, i, a) => i === 0 || v - a[i - 1] > 3);
  const cols = uniq([
    0,
    left,
    ...[1, 2, 3].map((k) => left + ((right - left) * k) / 4),
    right,
    W,
  ]);
  const rowsY = uniq([0, ...bands.flatMap((b) => [b.y0, b.y1]), H]);
  const guides: Stroke[] = [
    ...cols.map((x) => ({ d: `M${x.toFixed(1)} ${-ext} V${H + ext}`, t: 0, dur: 0 })),
    ...rowsY.map((y) => ({ d: `M${-ext} ${y.toFixed(1)} H${W + ext}`, t: 0, dur: 0 })),
  ].map((g) => ({
    ...g,
    t: T.guides + rand() * T.guideSpread,
    dur: T.guideDraw * (0.7 + rand() * 0.6),
  }));

  const stagger = Math.min(T.itemStagger, Math.max(10, 950 / count));
  const itemAt = plot.items.map((_, i) =>
    Math.max(T.items, T.items + rank[i] * stagger + (rand() - 0.45) * T.itemJitter),
  );
  const itemDraw = plot.items.map(() => T.draw * (0.6 + rand() * 0.8));
  const itemsEnd = plot.items.reduce<number>(
    (m, _, i) => Math.max(m, itemAt[i] + itemDraw[i]),
    T.items,
  );

  const ready = plot.items.map(
    (_, i) => itemAt[i] + itemDraw[i] * T.regionReady + rand() * T.regionPause,
  );
  const contains = (it: Rect, x: number, y: number) =>
    x >= it.x - 2 && x <= it.x + it.w + 2 && y >= it.y - 2 && y <= it.y + it.h + 2;
  const regionReady = (x: number, y: number) => {
    let at = T.frame + T.frameDraw * T.regionReady;
    let nearest = -1;
    let best = Infinity;
    plot.items.forEach((it, i) => {
      if (contains(it, x, y)) at = Math.max(at, ready[i]);
      const dist = Math.abs(it.y + it.h / 2 - y) + Math.abs(it.x + it.w / 2 - x) * 0.25;
      if (dist < best) [best, nearest] = [dist, i];
    });
    return nearest >= 0 ? Math.max(at, ready[nearest] - 80) : at;
  };

  const order2 = plot.details
    .map((dt, i) => ({ i, key: Math.round(dt.y / 6) * 10000 + dt.x }))
    .sort((a, b) => a.key - b.key);
  const localRank = new Array<number>(plot.details.length);
  const seen = new Map<number, number>();
  order2.forEach(({ i }) => {
    const dt = plot.details[i];
    const region = Math.round(regionReady(dt.x + 1, dt.y + 1));
    const n = seen.get(region) ?? 0;
    localRank[i] = n;
    seen.set(region, n + 1);
  });
  const detailAt = plot.details.map((dt, i) => {
    const lag = rand() < T.lateChance ? T.late * (0.6 + rand() * 0.8) : 0;
    return Math.max(
      T.frame + 160,
      regionReady(dt.x + 1, dt.y + 1) +
        localRank[i] * T.detailStep +
        (rand() - 0.4) * T.jitter +
        lag,
    );
  });
  const detailDraw = plot.details.map((dt) => {
    const base =
      dt.kind === 'path'
        ? T.pathDraw
        : dt.kind === 'text'
          ? Math.min(360, 110 + dt.w * 1.2)
          : T.shapeDraw;
    return base * (0.6 + rand() * 0.7);
  });
  const hatchOut = plot.items.map((_, i) => ready[i] + 150);
  const looksDone = 0.6;
  const detailsEnd = detailAt.reduce<number>(
    (m, t, i) => Math.max(m, t + detailDraw[i] * looksDone),
    itemsEnd * 0.9,
  );

  const surfaceAt = T.frame + T.frameDraw * 0.6;
  const boxDone = (x: number, y: number) =>
    plot.items.reduce<number>(
      (m, it, k) => (contains(it, x, y) ? Math.max(m, itemAt[k] + itemDraw[k]) : m),
      T.frame + T.frameDraw,
    );
  const own = plot.details.map((dt, i) =>
    Math.max(surfaceAt + HIFI.surface, boxDone(dt.x + 1, dt.y + 1), detailAt[i] + detailDraw[i]),
  );
  const allDone = new Map<Element, number>();
  plot.details.forEach((dt, i) => allDone.set(dt.el, Math.max(allDone.get(dt.el) ?? 0, own[i])));
  const revealAt = plot.details.map(
    (dt) => (allDone.get(dt.el) ?? 0) + HIFI.beat * (0.15 + rand() * 0.7),
  );
  const revealDur = plot.details.map(() => HIFI.fade * (0.7 + rand() * 0.6));
  const itemOut = plot.items.map((it, i) => {
    let last = -1;
    plot.details.forEach((dt, k) => {
      if (contains(it, dt.x + 1, dt.y + 1)) last = Math.max(last, revealAt[k]);
    });
    return last >= 0 ? last + 40 : itemAt[i] + itemDraw[i] + HIFI.beat * (0.5 + rand());
  });
  const lastReveal = revealAt.reduce<number>(
    (m, t, i) => Math.max(m, t + revealDur[i] * 0.6),
    surfaceAt,
  );
  const sorted = [...revealAt].sort((a, b) => a - b);
  const midway = sorted[Math.floor(sorted.length * 0.5)] ?? surfaceAt;
  const restAt = Math.max(midway, lastReveal - HIFI.rest * 0.5);
  const guideOut = guides.map(() => midway + rand() * (restAt - midway));
  const blockOut = blocks.map(() => midway + rand() * (restAt - midway));

  const rows = new Map<number, number>();
  let floor = -Infinity;
  plot.items
    .map((it, i) => ({ i, cy: it.y + it.h / 2, label: it.label }))
    .filter((a) => a.label)
    .sort((a, b) => a.cy - b.cy)
    .forEach(({ i, cy }) => {
      const y = Math.max(cy, floor + ANNOTATION_STEP);
      rows.set(i, y);
      floor = y;
    });

  return {
    guides,
    blocks,
    itemAt,
    itemDraw,
    hatchOut,
    detailAt,
    detailDraw,
    rows,
    surfaceAt,
    revealAt,
    revealDur,
    itemOut,
    guideOut,
    blockOut,
    restAt,
    drawnAt: Math.max(detailsEnd, T.frame + T.frameDraw),
    end: Math.max(restAt + HIFI.rest + 240, lastReveal, ...itemOut.map((t) => t + 460)),
  };
};
