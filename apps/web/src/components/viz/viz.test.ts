import { afterEach, describe, expect, it } from 'vitest';
import { formatModelRate, setActiveDisplayCurrency } from '../../utils/format';
import { heatLevel, labelTicks, niceScale, roundAbove, roundBelow, smoothPath, squarify, total } from './scale';
import { axisFor, count, fit, money, moneyTick, shortMoney, spacedLabels, textWidth, wrap } from './text';

afterEach(() => setActiveDisplayCurrency('USD'));

const moneyAxis = (max: number, min = 0) => {
  const axis = axisFor(undefined, [max]);
  return labelTicks(niceScale(min, max, axis.nice), axis.write).map((t) => t.text);
};

describe('axis numbers', () => {
  it('stay round and distinct from fractions of a cent to millions', () => {
    expect(moneyAxis(0.03)).toEqual(['$0', '$0.01', '$0.02', '$0.03']);
    expect(moneyAxis(0.004)).toEqual(['$0', '$0.001', '$0.002', '$0.003', '$0.004']);
    expect(moneyAxis(1300)).toEqual(['$0', '$500', '$1k', '$1.5k']);
    expect(moneyAxis(1_150_000)).toEqual(['$0', '$500k', '$1M', '$1.5M']);
    expect(moneyAxis(2)).toEqual(['$0', '$0.50', '$1.00', '$1.50', '$2.00']);
    for (let p = -5; p < 9; p++) {
      for (const m of [1, 1.7, 3.3, 7.9, 9.99]) {
        const texts = moneyAxis(m * 10 ** p);
        expect(new Set(texts).size).toBe(texts.length);
        expect(texts.length).toBeGreaterThanOrEqual(3);
        expect(texts.length).toBeLessThanOrEqual(6);
      }
    }
  });

  it('cover every value and include zero', () => {
    for (const max of [0.0007, 1, 24.99, 25, 101, 987_654]) {
      const s = niceScale(0, max);
      expect(s.min).toBe(0);
      expect(s.max).toBeGreaterThanOrEqual(max * (1 - 1e-9));
    }
    const mixed = niceScale(-40, 100);
    expect(mixed.min).toBeLessThanOrEqual(-40);
    expect(mixed.ticks).toContain(0);
  });

  it('never show half a person, and show one zero when there is nothing', () => {
    for (const max of [1, 2, 3, 5, 7, 10]) {
      const axis = axisFor(count, [max]);
      expect(axis.nice).toEqual({ whole: true });
      expect(niceScale(0, max, axis.nice).ticks.every(Number.isInteger)).toBe(true);
    }
    expect(moneyAxis(0)).toEqual(['$0']);
  });

  it('are round in the currency of the organization', () => {
    setActiveDisplayCurrency('THB', 34.7);
    expect(moneyAxis(100)).toEqual(['฿0', '฿1k', '฿2k', '฿3k', '฿4k']);
  });
});

describe('amounts', () => {
  it('never call a small amount nothing', () => {
    expect(money(0)).toBe('$0');
    expect(money(0.004)).toBe('under $0.01');
    expect(money(0.035)).toBe('$0.04');
    expect(money(20)).toBe('$20');
    expect(money(4.2)).toBe('$4.20');
    expect(money(16384.79)).toBe('$16,385');
    expect(money(-80)).toBe('−$80');
    expect(money(-0.006)).toBe('−under $0.01');
    expect(money(Number.NaN)).toBe('$0');
  });
  it('converts per-million model rates to the active display currency', () => {
    expect(formatModelRate(2)).toBe('$2.00');
    setActiveDisplayCurrency('THB', 34.7);
    expect(formatModelRate(2)).toBe('฿69.40');
    expect(formatModelRate(0.05)).toBe('฿1.74');
  });
  it('shorten without odd steps', () => {
    expect(shortMoney(26451)).toBe('$26.5k');
    expect(shortMoney(999_990)).toBe('$1M');
    expect(shortMoney(1_240_000)).toBe('$1.2M');
    expect(moneyTick(-500, 500)).toBe('−$500');
  });
});

describe('labels', () => {
  const days = Array.from({ length: 31 }, (_, i) => `Dec ${i + 1}`);
  it('never touch and keep both ends', () => {
    for (const n of [1, 2, 9, 23, 31, 366]) {
      for (const width of [120, 300, 560, 1100]) {
        const labels = Array.from({ length: n }, (_, i) => days[i % 31]);
        const placed = spacedLabels(labels, (i) => 40 + ((width - 50) * i) / Math.max(1, n - 1), 40, width - 10).sort((a, b) => a.x - b.x);
        expect(placed.some((p) => p.key === 0)).toBe(true);
        if (n > 1 && width > 120) expect(placed.some((p) => p.key === n - 1)).toBe(true);
        for (let i = 1; i < placed.length; i++) {
          const space = placed[i].x - textWidth(placed[i].text) / 2 - (placed[i - 1].x + textWidth(placed[i - 1].text) / 2);
          expect(space).toBeGreaterThanOrEqual(11.9);
        }
      }
    }
  });
  it('wrap and shorten long names', () => {
    expect(wrap('Core Platform Engineering', 90, 2).length).toBe(2);
    expect(wrap('67% used, full Dec\u00A031', 100, 2)).not.toContain('31');
    expect(textWidth(fit('An extremely long name for a team in the company', 80))).toBeLessThanOrEqual(80);
    expect(fit('Short', 200)).toBe('Short');
    expect(fit('Anything', 2)).toBe('');
  });
});

describe('shapes', () => {
  it('draw one point, two points and flat lines without NaN', () => {
    expect(smoothPath([])).toBe('');
    expect(smoothPath([[5, 5]])).toBe('M5 5');
    for (const pts of [[[0, 1], [1, 1], [2, 1]], [[0, 0], [1, 9], [2, 0], [3, 0]]] as Array<Array<[number, number]>>) {
      expect(smoothPath(pts)).not.toMatch(/NaN|Infinity/);
    }
  });
  it('fill the tile area exactly, in proportion', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ value: 1 + ((i * 37) % 90) }));
    const placed = squarify(items, { x: 0, y: 0, w: 700, h: 250 });
    expect(placed).toHaveLength(60);
    expect(total(placed.map((p) => p.rect.w * p.rect.h))).toBeCloseTo(700 * 250, 3);
    const perUnit = (700 * 250) / total(items.map((i) => i.value));
    for (const p of placed) expect(p.rect.w * p.rect.h).toBeCloseTo(p.item.value * perUnit, 3);
    expect(squarify([{ value: 0 }], { x: 0, y: 0, w: 10, h: 10 })).toEqual([]);
  });
  it('grade shades and round limits', () => {
    expect([0, 1, 20, 21, 100].map((v) => heatLevel(v, 100))).toEqual([0, 1, 1, 2, 5]);
    expect(roundBelow(310)).toBe(300);
    expect(roundAbove(9.4)).toBe(10);
    expect(roundAbove(0.012)).toBe(0.015);
  });
});
