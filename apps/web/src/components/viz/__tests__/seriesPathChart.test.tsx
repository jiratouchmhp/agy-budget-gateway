import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { overlaps } from '../scale';
import {
  SeriesPathChart,
  buildSeriesPathDrawing,
  frontierOf,
  type PathSeries,
  type SeriesPathChartProps,
} from '../SeriesPathChart';

const usd = (v: number) => `$${v.toFixed(2)}`;
const line = (id: string, points: Array<[label: string, x: number, y: number]>, ring?: string): PathSeries => ({
  id,
  label: `Model ${id}`,
  color: 'var(--viz-1)',
  points: points.map(([label, x, y]) => ({ id: label || 'only', label, x, y, ring: label === ring })),
});
const base: Omit<SeriesPathChartProps, 'label' | 'series'> = {
  xLabel: 'Average cost per task',
  yLabel: 'Tasks solved',
  xFormat: usd,
  xScale: 'log',
  frontier: { x: 'lower', y: 'higher', label: 'Best trade-offs' },
};
const draw = (series: PathSeries[], width = 664, extra: Partial<SeriesPathChartProps> = {}) =>
  buildSeriesPathDrawing(width, 372, { ...base, ...extra, series });

const three = [
  line('A', [['Low', 0.04, 47], ['Medium', 0.09, 78], ['High', 0.19, 81], ['XHigh', 0.46, 81]], 'Medium'),
  line('B', [['Low', 0.02, 39], ['Medium', 0.05, 64], ['High', 0.11, 69], ['XHigh', 0.24, 72]]),
  line('C', [['Low', 0.1, 61], ['Medium', 0.21, 81], ['High', 0.44, 86], ['XHigh', 0.98, 86]]),
];
const eight = Array.from({ length: 8 }, (_, i) =>
  line(String(i + 1), ['Low', 'Medium', 'High'].map((l, k) => [l, 0.03 * (1 + i * 0.3) * 2 ** k, 40 + i * 4 + k * 12])),
);

function expectNoCollisions(d: ReturnType<typeof draw>, width: number) {
  const boxes = [...d.seriesLabels, ...d.pointLabels].map((l) => l.box);
  boxes.forEach((a, i) => {
    boxes.slice(i + 1).forEach((b) => expect(overlaps(a, b)).toBe(false));
    d.spots.forEach((s) => expect(overlaps(a, { x: s.x - s.r, y: s.y - s.r, w: s.r * 2, h: s.r * 2 })).toBe(false));
    expect(a.x).toBeGreaterThanOrEqual(0);
    expect(a.x + a.w).toBeLessThanOrEqual(width);
  });
}

describe('SeriesPathChart', () => {
  it('names every line once and every step, without collisions', () => {
    const d = draw(three);
    expect(d.seriesLabels.map((l) => l.id).sort()).toEqual(['A', 'B', 'C']);
    expect(d.pointLabels).toHaveLength(12);
    expect(d.namedBelow).toEqual([]);
    expectNoCollisions(d, 664);
  });

  it('does not put a step name next to the dot of another line', () => {
    const series = [
      line('Helium', [['Low', 0.104, 66.7], ['Medium', 0.181, 83.3], ['High', 0.319, 83.3]]),
      line('4 Hydrogen', [['Low', 0.121, 50], ['Medium', 0.204, 83.3], ['High', 0.347, 100]]),
      line('4 Neon', [['Low', 0.287, 66.7], ['Medium', 0.496, 100], ['High', 1, 83.3]]),
    ];
    for (let width = 560; width <= 720; width += 5) {
      const d = draw(series, width, { yKind: 'percent', frontier: undefined });
      const label = d.pointLabels.find((l) => l.id === '4 Neon:Medium');
      if (!label) continue;
      const { x, y, w, h } = label.box;
      const gap = (s: { x: number; y: number }) =>
        Math.hypot(Math.max(x - s.x, 0, s.x - x - w), Math.max(y - s.y, 0, s.y - y - h));
      const [own, hydrogenHigh] = [d.spots[7], d.spots[5]];
      expect(gap(own) + 12, `at ${width}`).toBeLessThanOrEqual(gap(hydrogenHigh));
    }
  });

  it('still names 1 to 8 lines on a phone', () => {
    for (let n = 1; n <= 8; n += 1) {
      const d = draw(eight.slice(0, n), 300);
      expect(d.seriesLabels.length + d.namedBelow.length).toBe(n);
      expectNoCollisions(d, 300);
    }
  });

  it('never draws a percent axis above 100', () => {
    for (const y of [100, 99, 0]) {
      const d = draw([line('A', [['', 0.05, y]]), line('B', [['', 0.06, y]])]);
      expect(Math.max(...d.yTicks)).toBeLessThanOrEqual(100);
      expect(Math.min(...d.yTicks)).toBeGreaterThanOrEqual(0);
      d.spots.forEach((s) => expect(Number.isFinite(s.y)).toBe(true));
    }
  });

  it('handles one point per line, equal values, zero on a log axis and bad numbers', () => {
    const same = draw([line('A', [['', 0.05, 100]]), line('B', [['', 0.05, 100]]), line('C', [['', 0.05, 100]])]);
    // Three dots in one place are rings of different sizes, and the hover card names the others.
    expect(new Set(same.spots.map((s) => s.r)).size).toBe(3);
    expect(same.point(0).note).toBe('Same place: Model B, Model C');
    const zero = draw([line('A', [['Low', 0, 40], ['High', 5, Number.NaN]])]);
    zero.spots.forEach((s) => expect(Number.isFinite(s.x) && Number.isFinite(s.y)).toBe(true));
  });

  it('shades only the points nothing else beats, in the direction the caller gives', () => {
    expect(draw(three).frontierIds).toEqual(['B:Low', 'A:Low', 'B:Medium', 'A:Medium', 'A:High', 'C:High']);
    const points = [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 1 }];
    expect(frontierOf(points, { x: 'higher', y: 'lower' })).toEqual([{ x: 3, y: 1 }]);
    expect(draw(three, 664, { frontier: undefined }).frontierIds).toEqual([]);
  });

  it('moves along a line and between lines with the arrow keys', () => {
    const d = draw(three);
    expect(d.start).toBe(1);
    expect(d.move!(1, 'ArrowRight')).toBe(2);
    expect(d.move!(1, 'ArrowDown')).toBe(5);
    expect(d.move!(5, 'ArrowUp')).toBe(1);
    expect(d.move!(1, 'ArrowUp')).toBe(1);
    expect(d.point(1).title).toBe('Model A · Medium');
    expect(d.point(1).rows.map((r) => r.value)).toEqual(['78%', '$0.09']);
    expect(d.hit(d.spots[4].x + 3, d.spots[4].y)).toBe(4);
    expect(d.hit(0, 0)).toBeNull();
  });

  it('offers the table and says when there is nothing to show', () => {
    const html = renderToStaticMarkup(createElement(SeriesPathChart, { ...base, label: 'Score and cost', series: three }));
    expect(html).toContain('data-viz="SeriesPathChart"');
    expect(html).toContain('View table');
    expect(html).toContain('Best trade-offs');
    const empty = renderToStaticMarkup(createElement(SeriesPathChart, { ...base, label: 'Score and cost', series: [] }));
    expect(empty).not.toContain('View table');
  });
});

describe('SeriesPathChart options for other pages', () => {
  const month = (id: string, days: number, ring = false): PathSeries => ({
    id,
    label: `Month ${id}`,
    color: 'var(--viz-1)',
    points: Array.from({ length: days }, (_, i) => ({ id: String(i), label: `Day ${i + 1}`, x: i + 1, y: i * 4, ring: ring && i === days - 1 })),
  });

  it('draws only the end dots of long lines, but every day can still be read', () => {
    const extra = { dots: 'ends', xScale: 'linear', xRange: [1, 31], xTicks: [1, 15, 29], yKind: 'value', frontier: undefined } as const;
    const d = draw([month('A', 12, true), month('B', 31)], 664, extra);
    expect(d.count).toBe(43);
    expect(d.pointLabels.map((l) => l.id).sort()).toEqual(['A:11', 'B:30']);
    expect(d.hit(d.spots[4].x, d.spots[4].y)).toBe(4);
    const svg = renderToStaticMarkup(createElement('svg', null, d.svg));
    expect(svg.match(/<circle/g)).toHaveLength(3);
    expect(svg).toContain('>$29.00<');
  });

  it('gives small and large values equal room on a log axis, and stays linear at zero', () => {
    const rows = [line('A', [['a', 1, 0.01], ['b', 10, 0.1], ['c', 100, 1]])];
    const [a, b, c] = draw(rows, 664, { yKind: 'value', yScale: 'log', yFormat: usd }).spots;
    expect(a.y - b.y).toBeCloseTo(b.y - c.y, 5);
    const zero = draw([line('A', [['a', 1, 0], ['b', 10, 1]])], 664, { yKind: 'value', yScale: 'log' });
    zero.spots.forEach((s) => expect(Number.isFinite(s.y)).toBe(true));
  });

  it('draws the equal line only for two percent axes', () => {
    const svg = (extra: Partial<SeriesPathChartProps>) =>
      renderToStaticMarkup(createElement('svg', null, draw([line('A', [['', 20, 40], [' ', 60, 30]])], 664, { xScale: 'linear', equalLine: 'Equal share', ...extra }).svg));
    expect(svg({ xKind: 'percent' })).toContain('data-equal-line');
    expect(svg({ xKind: 'percent' })).toContain('Equal share');
    expect(svg({})).not.toContain('data-equal-line');
  });

  it('draws range bars, the better arrow, full dot names and faded ruled-out notes', () => {
    const series: PathSeries[] = [
      {
        id: 'helium',
        label: 'Helium',
        color: 'var(--viz-1)',
        points: [{ id: 'm', label: 'Medium', x: 0.21, y: 92, range: [64, 99], ring: true }],
      },
      {
        id: 'hydrogen',
        label: 'Hydrogen',
        color: 'var(--viz-2)',
        points: [
          { id: 'm', label: 'Medium', x: 0.32, y: 71, range: [42, 89], faded: true, note: 'Ruled out: leaked a secret' },
          { id: 'h', label: 'High', x: 0.38, y: 96, range: [70, 100] },
        ],
      },
    ];
    const d = draw(series, 560, {
      xScale: 'linear',
      frontier: undefined,
      better: { x: 'lower', y: 'higher', label: 'Better' },
      fullNames: true,
    });
    expect(d.ranges).toHaveLength(3);
    expect(d.ranges.every((r) => r.w > 0 && r.h > 0)).toBe(true);
    expect(d.seriesLabels.map((l) => l.text).sort()).toEqual([
      'Helium · Medium',
      'Hydrogen · High',
      'Hydrogen · Medium',
    ]);
    expect(d.pointLabels).toEqual([]);
    expect(d.point(1).note).toBe('Ruled out: leaked a secret');
    expect(d.point(1).rows[0].color).toBe('var(--subtle)');
    expectNoCollisions(d, 560);
    const svg = renderToStaticMarkup(createElement('svg', null, d.svg));
    expect(svg).toContain('data-better');
    expect(svg).toContain('>Better<');
    expect(svg).toContain('data-ranges');
  });

  it('places full labels beside overlapping concentric dots without colliding with the outer ring', () => {
    const series: PathSeries[] = [
      { id: 'a', label: 'Helium', color: 'var(--viz-1)', points: [{ id: 'm', label: 'Medium', x: 0.21, y: 100, range: [76, 100], ring: true }] },
      { id: 'b', label: 'Hydrogen', color: 'var(--viz-2)', points: [{ id: 'm', label: 'Medium', x: 0.21, y: 100, range: [76, 100] }] },
    ];
    const d = draw(series, 560, { xScale: 'linear', frontier: undefined, fullNames: true });
    expect(d.seriesLabels).toHaveLength(2);
    expectNoCollisions(d, 560);
  });

  it('uses custom round ticks on a linear axis when at least two fit in range', () => {
    const series: PathSeries[] = [
      { id: 'a', label: 'A', color: 'var(--viz-1)', points: [{ id: '1', label: '', x: 104_000, y: 90 }] },
      { id: 'b', label: 'B', color: 'var(--viz-2)', points: [{ id: '1', label: '', x: 191_000, y: 95 }] },
    ];
    const fmt = (ms: number) => `${ms / 60_000}m`;
    const svg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        draw(series, 560, {
          xScale: 'linear',
          xFormat: fmt,
          xTicks: [60_000, 120_000, 180_000, 240_000],
          frontier: undefined,
        }).svg,
      ),
    );
    expect(svg).toContain('>2m<');
    expect(svg).toContain('>3m<');
  });

  it('draws dashed grey segments to faded points and solid series segments between active points', () => {
    const series: PathSeries[] = [
      {
        id: 'h',
        label: 'Hydrogen',
        color: 'var(--viz-2)',
        points: [
          { id: 'l', label: 'Low', x: 0.1, y: 50 },
          { id: 'm', label: 'Medium', x: 0.2, y: 70 },
          { id: 'h', label: 'High', x: 0.3, y: 95, faded: true },
        ],
      },
    ];
    const svg = renderToStaticMarkup(createElement('svg', null, draw(series, 560, { xScale: 'linear', frontier: undefined }).svg));
    expect(svg).toContain('stroke="var(--viz-2)"');
    expect(svg).toContain('stroke="var(--subtle)"');
    expect(svg).toContain('stroke-dasharray="4 4"');
  });

  it('adds intermediate log ticks when [1, 2, 5] leaves fewer than three ticks', () => {
    const series: PathSeries[] = [
      { id: 'a', label: 'A', color: 'var(--viz-1)', points: [{ id: '1', label: '', x: 0.32, y: 65 }] },
      { id: 'b', label: 'B', color: 'var(--viz-2)', points: [{ id: '1', label: '', x: 1.41, y: 77 }] },
    ];
    const svg = renderToStaticMarkup(createElement('svg', null, draw(series, 560, { xScale: 'log', frontier: undefined }).svg));
    expect(svg).toContain('>$0.30<');
    expect(svg).toContain('>$0.50<');
    expect(svg).toContain('>$1.00<');
    expect(svg).toContain('>$1.50<');
  });
});
