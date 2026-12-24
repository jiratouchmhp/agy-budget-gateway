import type { CSSProperties, ReactNode } from 'react';
import { safe, type Scale } from './scale';
import { textWidth, type PlacedLabel } from './text';

/** Passes a delay to the draw-in classes in viz.css. */
export const delay = (ms: number): CSSProperties => ({ '--viz-delay': `${Math.round(ms)}ms` }) as CSSProperties;

/** Later items start a little later, but the last one never starts after `limit`. */
export const stagger = (i: number, n: number, each: number, limit = 350): number => Math.min(i * each, (i / Math.max(1, n)) * limit);

export const BASE_LABEL = 26;

type Tick = { value: number; text: string };

/** Room the axis numbers need on the left. */
export const gutter = (ticks: readonly Tick[]): number => Math.ceil(Math.max(0, ...ticks.map((t) => textWidth(t.text)))) + 10;

/** Height on the page for a value. */
export const yOf = (scale: Scale, top: number, bottom: number) => (v: number) =>
  bottom - ((safe(v) - scale.min) / (scale.max - scale.min || 1)) * (bottom - top);

export function YAxis({ ticks, y, left, right }: { ticks: readonly Tick[]; y: (v: number) => number; left: number; right: number }) {
  return (
    <g>
      {ticks.map((t) => (
        <g key={t.text}>
          <line x1={left} x2={right} y1={y(t.value)} y2={y(t.value)} className={t.value === 0 ? 'stroke-line-strong' : 'stroke-line'} />
          <text x={left - 9} y={y(t.value) + 4} textAnchor="end" className="fill-muted text-caption">
            {t.text}
          </text>
        </g>
      ))}
    </g>
  );
}

export function XLabels({ labels, y }: { labels: readonly PlacedLabel[]; y: number }) {
  return (
    <g>
      {labels.map((l) => (
        <text key={l.key} x={l.x} y={y} textAnchor="middle" className="fill-muted text-caption">
          {l.text}
        </text>
      ))}
    </g>
  );
}

/** Colour that fades towards the bottom, under a line. */
export function Fade({ id, color, from = 0.26, to = 0 }: { id: string; color: string; from?: number; to?: number }) {
  return (
    <defs>
      <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stopColor={color} stopOpacity={from} />
        <stop offset="1" stopColor={color} stopOpacity={to} />
      </linearGradient>
    </defs>
  );
}

/** A dot with a ring in the card colour, so that it stays visible on top of a line. */
export const Dot = ({ x, y, color, r = 4.5 }: { x: number; y: number; color: string; r?: number }) => (
  <circle cx={x} cy={y} r={r} fill={color} className="stroke-card" strokeWidth={2} />
);

/** A bold note inside the drawing. */
export function Note({
  x,
  y,
  anchor = 'middle',
  color,
  children,
}: {
  x: number;
  y: number;
  anchor?: 'start' | 'middle' | 'end';
  color?: string;
  children: ReactNode;
}) {
  return (
    <text
      x={x}
      y={y}
      textAnchor={anchor}
      className="viz-halo fill-secondary-ink text-caption font-semibold"
      style={color ? { fill: color } : undefined}
    >
      {children}
    </text>
  );
}

/** Colour of a share of a limit: blue, then amber, orange and red. */
export const capColor = (pct: number): string =>
  pct >= 100 ? 'var(--bad-fill)' : pct >= 90 ? 'var(--hot-fill)' : pct >= 70 ? 'var(--warn-fill)' : 'var(--viz-1)';

export const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, var(--card))`;

/** A name for a gradient that is safe inside url(#…). */
export const svgId = (id: string): string => id.replace(/[^\w-]/g, '');
