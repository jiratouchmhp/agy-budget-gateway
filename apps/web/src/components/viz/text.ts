/** Numbers as words, and how much room words need inside a drawing. */
import { formatDisplayCurrency, getActiveDisplayCurrency } from '../../utils/format';
import { overlaps, type Rect } from './scale';

export type Format = (value: number) => string;

const currencySign = () => formatDisplayCurrency(0).replace(/[\d.,\s-]+/g, '');

/** An amount as people say it: "$0", "under $0.01", "$4.20", "$16,385". Uses the organization's currency. */
export function money(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return `${currencySign()}0`;
  const shown = Math.abs(usd) * getActiveDisplayCurrency().rate;
  if (shown < 0.01) return `${usd < 0 ? '−under ' : 'under '}${currencySign()}0.01`;
  const whole = shown >= 99.995 || Math.abs(shown - Math.round(shown)) < 0.005;
  const text = formatDisplayCurrency(Math.abs(usd), { decimals: whole ? 0 : 2 });
  return usd < 0 ? `−${text}` : text;
}

const UNITS: Array<[size: number, mark: string]> = [
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'k'],
];

/** A short amount for tight places: "$26.5k", "$1.2M". */
export function shortMoney(usd: number): string {
  const v = Math.abs(usd) * getActiveDisplayCurrency().rate;
  const unit = UNITS.find(([size]) => v >= size * 0.99995);
  if (!unit) return money(usd);
  return `${usd < 0 ? '−' : ''}${currencySign()}${Number((v / unit[0]).toFixed(1))}${unit[1]}`;
}

/** An axis number with just enough decimals to keep neighbouring steps apart. */
export function moneyTick(usd: number, stepUsd: number): string {
  const { rate } = getActiveDisplayCurrency();
  const v = Math.abs(usd) * rate;
  const sign = usd < 0 ? '−' : '';
  if (v < 1e-12) return `${currencySign()}0`;
  const unit = UNITS.find(([size]) => v >= size * (1 - 1e-9));
  if (unit) return `${sign}${currencySign()}${Number((v / unit[0]).toFixed(3))}${unit[1]}`;
  const step = stepUsd * rate;
  let decimals = 0;
  while (decimals < 6 && Math.abs(step * 10 ** decimals - Math.round(step * 10 ** decimals)) > 1e-6) decimals++;
  return `${sign}${currencySign()}${v.toFixed(decimals === 1 ? 2 : decimals)}`;
}

export const count: Format = (v) => Math.round(v).toLocaleString('en-US');

export const percent: Format = (v) => (v > 0 && v < 1 ? 'under 1%' : `${Math.round(v)}%`);

/** How round an axis should be, and how to write it, for the format a chart was given. */
export function axisFor(format: Format | undefined, values: readonly (number | null)[], tickFormat?: Format) {
  if (!format) {
    return {
      nice: { rate: getActiveDisplayCurrency().rate },
      write: tickFormat ? (v: number) => tickFormat(v) : moneyTick,
    };
  }
  return {
    nice: { whole: values.every((v) => v === null || Number.isInteger(v)) },
    write: (v: number) => (tickFormat ?? format)(v),
  };
}

const FAMILY = 'Inter, "Noto Sans Thai", "Segoe UI", Roboto, Arial, sans-serif';
let brush: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** Calls back when web fonts have arrived, because every text is then a little wider or narrower. */
export function onFontsLoaded(redraw: () => void): () => void {
  const loaded = () => {
    widths.clear();
    redraw();
  };
  document.fonts?.addEventListener('loadingdone', loaded);
  return () => document.fonts?.removeEventListener('loadingdone', loaded);
}

/** Width of one line of text in pixels. */
export function textWidth(text: string, weight = 400, size = 12): number {
  const key = `${weight}|${size}|${text}`;
  const known = widths.get(key);
  if (known !== undefined) return known;
  if (brush === undefined) brush = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  let width = text.length * size * 0.58;
  if (brush) {
    brush.font = `${weight} ${size}px ${FAMILY}`;
    // Figures are drawn at equal widths, which is slightly wider than the canvas measures.
    width = brush.measureText(text.replace(/\d/g, '0')).width + 1;
  }
  if (widths.size > 4000) widths.clear();
  widths.set(key, width);
  return width;
}

/** Shortens text with an ellipsis so that it fits. */
export function fit(text: string, max: number, weight = 400, size = 12): string {
  if (textWidth(text, weight, size) <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${text.slice(0, mid).trimEnd()}…`, weight, size) <= max) lo = mid;
    else hi = mid - 1;
  }
  return lo === 0 ? '' : `${text.slice(0, lo).trimEnd()}…`;
}

/** Like `fit`, but gives nothing at all when only a few letters would be left. */
export function fitOrDrop(text: string, max: number, weight = 400, size = 12): string {
  const out = fit(text, max, weight, size);
  return out === text || out.length >= 8 ? out : '';
}

/** Breaks a label into at most `lines` lines. Only the last one may be shortened. */
export function wrap(text: string, max: number, lines: number, weight = 400, size = 12): string[] {
  const out: string[] = [];
  let words = text.split(/[ \t\n\r]+/).filter(Boolean);
  while (words.length > 0 && out.length < lines) {
    if (out.length === lines - 1) {
      out.push(fit(words.join(' '), max, weight, size));
      break;
    }
    let taken = 1;
    while (taken < words.length && textWidth(words.slice(0, taken + 1).join(' '), weight, size) <= max) taken++;
    out.push(fit(words.slice(0, taken).join(' '), max, weight, size));
    words = words.slice(taken);
  }
  return out;
}

export interface PlacedLabel {
  key: number;
  x: number;
  text: string;
}

/** Keeps the labels that fit side by side. Earlier entries win. `x` is the middle, moved inward at the edges. */
export function placeLabels(wanted: readonly PlacedLabel[], left: number, right: number, gap = 12): PlacedLabel[] {
  const taken: Rect[] = [];
  const out: PlacedLabel[] = [];
  for (const label of wanted) {
    const w = textWidth(label.text);
    const x = Math.max(left + w / 2, Math.min(right - w / 2, label.x));
    const box = { x: x - w / 2, y: 0, w, h: 1 };
    if (taken.some((t) => overlaps(t, box, gap))) continue;
    taken.push(box);
    out.push({ ...label, x });
  }
  return out;
}

const STRIDES = [1, 2, 3, 4, 5, 7, 10, 14, 15, 21, 30, 45, 60, 90, 120, 180, 365];

/** Evenly spaced labels along the bottom that never touch. The first and last are always there. */
export function spacedLabels(labels: readonly string[], at: (i: number) => number, left: number, right: number): PlacedLabel[] {
  const n = labels.length;
  const make = (i: number): PlacedLabel => ({ key: i, x: at(i), text: labels[i] });
  if (n === 0) return [];
  for (const stride of STRIDES) {
    if (stride > 1 && stride >= n) break;
    const inner = Array.from({ length: Math.ceil(n / stride) }, (_, k) => k * stride).filter((i) => i > 0 && i < n - 1);
    const placed = placeLabels([make(0), ...(n > 1 ? [make(n - 1)] : []), ...inner.map(make)], left, right);
    const last = inner[inner.length - 1];
    const missing = inner.filter((i) => !placed.some((p) => p.key === i));
    if (missing.length === 0 || (missing.length === 1 && missing[0] === last)) return placed;
  }
  return placeLabels(n > 1 ? [make(0), make(n - 1)] : [make(0)], left, right);
}
