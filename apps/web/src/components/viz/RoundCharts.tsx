import type { ReactNode } from 'react';
import { useUiWords } from '../ui/words';
import { VizFrame, type VizValueProps, type VizBaseProps } from './VizFrame';
import { capColor, delay, stagger } from './parts';
import { clamp, safe, total as addUp } from './scale';
import { money, percent, textWidth, type Format } from './text';
import type { CSSProperties } from 'react';

const turn = (length: number, ms: number): CSSProperties => ({ '--viz-turn': `${length}`, ...delay(ms) }) as CSSProperties;

/** One piece of a circle, starting at 12 o'clock. `from` and `share` are parts of a whole turn. */
function Arc({
  cx,
  cy,
  r,
  from,
  share,
  color,
  width,
  round = false,
  gap = 0,
  ms = 0,
  moving = true,
}: {
  cx: number;
  cy: number;
  r: number;
  from: number;
  share: number;
  color: string;
  width: number;
  /** Round ends that stay inside the share, so 97% does not look like a full circle. */
  round?: boolean;
  gap?: number;
  ms?: number;
  moving?: boolean;
}) {
  const full = 2 * Math.PI * r;
  const whole = share >= 0.9995;
  const cut = whole ? 0 : round ? width : gap;
  const length = whole ? full : Math.max(round ? 0.01 : 1.5, full * share - cut);
  const start = full * from + (whole ? 0 : Math.min(cut, full * share) / 2);
  return (
    <circle
      className={moving ? 'viz-sweep' : undefined}
      style={turn(full, ms)}
      cx={cx}
      cy={cy}
      r={r}
      fill="none"
      stroke={color}
      strokeWidth={width}
      strokeLinecap={round && !whole ? 'round' : undefined}
      strokeDasharray={whole ? undefined : `${length} ${full}`}
      strokeDashoffset={whole ? undefined : -start}
      transform={`rotate(-90 ${cx} ${cy})`}
    />
  );
}

const Centre = ({ children, className = 'inset-0' }: { children: ReactNode; className?: string }) => (
  <div
    className={`pointer-events-none absolute grid place-content-center justify-items-center text-center text-secondary-ink ${className}`}
  >
    {children}
  </div>
);

/** Turns a pointer position into distance from the middle and part of a turn from 12 o'clock. */
const polar = (x: number, y: number, cx: number, cy: number) => ({
  distance: Math.hypot(x - cx, y - cy),
  turn: (Math.atan2(x - cx, cy - y) / (2 * Math.PI) + 1) % 1,
});

const share = (v: number) => (v > 0 && v < 0.01 ? 'under 1%' : `${Math.round(v * 100)}%`);

export interface DonutPart {
  id: string;
  label: string;
  value: number;
  color: string;
  display?: string;
}

export interface DonutChartProps extends VizValueProps {
  parts: readonly DonutPart[];
  centre?: ReactNode;
  /** The whole circle, when the parts do not fill it. For example 5 steps of which 3 are done. */
  total?: number;
  thickness?: number;
}

/** Shares of a whole. */
export function DonutChart({ parts, centre, total, thickness, format, tickFormat: _, ...frame }: DonutChartProps) {
  const show = format ?? money;
  const shown = parts.filter((p) => safe(p.value) > 0);
  const sum = addUp(shown.map((p) => p.value));
  const whole = Math.max(total ?? 0, sum);

  return (
    <VizFrame
      name="DonutChart"
      height={160}
      {...frame}
      draw={(width, height) => {
        const size = Math.min(width, height);
        const line = thickness ?? (size < 100 ? 7 : 18);
        const r = Math.max(1, size / 2 - line / 2 - 1);
        const cx = width / 2;
        const cy = height / 2;
        let from = 0;
        const pieces = shown.map((p) => {
          const piece = { ...p, from, share: p.value / whole };
          from += piece.share;
          return piece;
        });
        const single = total !== undefined && pieces.length === 1;
        const middle = (i: number) => {
          const a = 2 * Math.PI * (pieces[i].from + pieces[i].share / 2);
          return { x: cx + r * Math.sin(a), y: cy - r * Math.cos(a) };
        };
        return {
          count: pieces.length,
          hit: (px, py) => {
            const p = polar(px, py, cx, cy);
            if (p.distance > size / 2 + 6) return null;
            if (pieces.length > 1 && p.distance < r - line / 2 - 6) return null;
            const i = pieces.findIndex((q) => p.turn >= q.from && p.turn <= q.from + q.share);
            return i >= 0 ? i : single ? 0 : null;
          },
          point: (i) => ({
            ...middle(i),
            title: pieces[i].label,
            rows: [
              { label: 'Value', value: pieces[i].display ?? show(pieces[i].value), color: pieces[i].color },
              { label: 'Share', value: share(pieces[i].share) },
            ],
          }),
          mark: (i) => (
            <Arc cx={cx} cy={cy} r={r} from={pieces[i].from} share={pieces[i].share} color={pieces[i].color} width={line + 4} round={single} gap={3} moving={false} />
          ),
          svg: (
            <>
              <circle cx={cx} cy={cy} r={r} fill="none" className="stroke-well" strokeWidth={line} />
              {pieces.map((p, i) => (
                <Arc
                  key={p.id}
                  cx={cx}
                  cy={cy}
                  r={r}
                  from={p.from}
                  share={p.share}
                  color={p.color}
                  width={line}
                  round={single}
                  gap={pieces.length > 1 ? 3 : 0}
                  ms={stagger(i, pieces.length, 90, 300)}
                />
              ))}
            </>
          ),
          html: centre ? <Centre>{centre}</Centre> : null,
        };
      }}
    />
  );
}

export interface GaugeChartProps extends VizBaseProps {
  /** 0 to 100. A higher value fills the gauge and keeps its real number in the text. */
  value: number;
  centre?: ReactNode;
  marks?: ReadonlyArray<{ value: number; label?: string; color?: string }>;
  /** Without it the colour follows the value: blue, amber from 70, orange from 90, red from 100. */
  color?: string;
  thickness?: number;
}

/** How full something is, on a half circle. */
export function GaugeChart({ value, centre, marks = [], color, thickness: wanted = 16, ...frame }: GaugeChartProps) {
  const words = useUiWords();
  const write = words.percent ?? percent;
  return (
    <VizFrame
      name="GaugeChart"
      height={150}
      {...frame}
      draw={(width, height) => {
        const v = Math.max(0, safe(value));
        const thickness = Math.min(wanted, width * 0.1);
        const cx = width / 2;
        // On a narrow gauge the text does not fit inside the arc chord, so it moves below.
        const below = width < 190 && Boolean(centre);
        const cy = height - (below ? 58 : 20);
        const out = thickness / 2 + 10;
        const angle = (at: number) => Math.PI * (1 - clamp(at, 0, 100) / 100);
        // The circle gets smaller when a mark's label would not fit beside it.
        const r = Math.max(
          thickness,
          Math.min(
            width / 2 - thickness / 2 - 2,
            cy - thickness / 2 - (marks.some((m) => m.label && Math.abs(m.value - 50) < 30) ? 18 : 4),
            ...marks.map((m) => {
              const c = Math.abs(Math.cos(angle(m.value)));
              return m.label && c > 0.05 ? (width / 2 - textWidth(m.label, 600) - 2) / c - out : Infinity;
            }),
          ),
        );
        const at = (p: number, d: number) => ({ x: cx + d * Math.cos(angle(p)), y: cy - d * Math.sin(angle(p)) });
        const arc = `M${cx - r} ${cy}A${r} ${r} 0 0 1 ${cx + r} ${cy}`;
        const half = Math.PI * r;
        const ink = color ?? capColor(v);
        const filled = (half * clamp(v, v > 0 ? 0.6 : 0, 100)) / 100;
        const tip = at(v, r);
        return {
          count: 1,
          hit: (px, py) => (Math.hypot(px - cx, py - cy) < r + thickness ? 0 : null),
          point: () => ({
            ...tip,
            title: frame.label,
            rows: [
              { label: words.now, value: write(v), color: ink },
              ...marks.map((m) => ({ label: m.label && !/^\d+%$/.test(m.label) ? m.label : words.mark, value: write(m.value), color: m.color })),
            ],
          }),
          svg: (
            <>
              <path d={arc} fill="none" className="stroke-well" strokeWidth={thickness} strokeLinecap="round" />
              {v > 0 && (
                <path
                  className="viz-sweep"
                  style={turn(half * 2, 0)}
                  d={arc}
                  fill="none"
                  stroke={ink}
                  strokeWidth={thickness}
                  strokeLinecap="round"
                  strokeDasharray={`${filled} ${half * 2}`}
                />
              )}
              {marks.map((m, i) => {
                const a = at(m.value, r - thickness / 2 - 3);
                const b = at(m.value, r + thickness / 2 + 3);
                const l = at(m.value, r + out);
                return (
                  <g key={i} className="viz-fade">
                    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="stroke-card" strokeWidth={6} strokeLinecap="round" />
                    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={m.color ?? 'var(--secondary-ink)'} strokeWidth={2.5} strokeLinecap="round" />
                    {m.label && (
                      <text
                        x={l.x}
                        y={l.y + 1}
                        textAnchor={Math.abs(m.value - 50) < 4 ? 'middle' : m.value > 50 ? 'start' : 'end'}
                        className="fill-muted text-caption font-semibold"
                      >
                        {m.label}
                      </text>
                    )}
                  </g>
                );
              })}
            </>
          ),
          html: centre ? <Centre className={below ? 'inset-x-0 bottom-0' : 'inset-x-0 bottom-3'}>{centre}</Centre> : null,
        };
      }}
    />
  );
}

export interface RingsChartProps extends VizBaseProps {
  /** Values from 0 to 100. The first one is the outer ring. */
  rings: ReadonlyArray<{ id: string; label: string; value: number; color: string; display?: string }>;
  format?: Format;
}

/** A few percentages inside each other. */
export function RingsChart({ rings, format = percent, ...frame }: RingsChartProps) {
  return (
    <VizFrame
      name="RingsChart"
      height={176}
      {...frame}
      empty={rings.length === 0}
      draw={(width, height) => {
        const size = Math.min(width, height);
        const cx = width / 2;
        const cy = height / 2;
        const step = Math.min(19, (size / 2 - 14) / rings.length);
        const line = step * 0.68;
        const radius = (i: number) => size / 2 - line / 2 - 1 - i * step;
        const part = (i: number) => clamp(safe(rings[i].value) / 100, 0, 1);
        const ring = (i: number, moving: boolean) =>
          part(i) > 0 && (
            <Arc
              key={rings[i].id}
              cx={cx}
              cy={cy}
              r={radius(i)}
              from={0}
              share={part(i)}
              color={rings[i].color}
              width={moving ? line : line + 3}
              round
              ms={stagger(i, rings.length, 120, 350)}
              moving={moving}
            />
          );
        return {
          count: rings.length,
          hit: (px, py) => {
            const { distance } = polar(px, py, cx, cy);
            if (distance > size / 2 + 6) return null;
            return clamp(Math.floor((size / 2 - distance) / step), 0, rings.length - 1);
          },
          point: (i) => {
            const a = 2 * Math.PI * part(i);
            return {
              x: cx + radius(i) * Math.sin(a),
              y: cy - radius(i) * Math.cos(a),
              title: rings[i].label,
              rows: [{ label: 'Share', value: rings[i].display ?? format(safe(rings[i].value)), color: rings[i].color }],
            };
          },
          mark: (i) => ring(i, false),
          svg: (
            <>
              {rings.map((r, i) => (
                <circle key={r.id} cx={cx} cy={cy} r={radius(i)} fill="none" className="stroke-well" strokeWidth={line} />
              ))}
              {rings.map((_, i) => ring(i, true))}
            </>
          ),
        };
      }}
    />
  );
}
