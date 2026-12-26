import { VizFrame, type VizDrawing, type VizValueProps } from './VizFrame';
import { Note, delay, stagger } from './parts';
import { clamp, maxOf, minOf, safe } from './scale';
import { fit, money, textWidth, wrap } from './text';

export interface ChartStep {
  id: string;
  label: string;
  /** A total is drawn from zero. A change is drawn from where the one before it ended, and may be negative. */
  value: number;
  kind: 'total' | 'change';
  color: string;
  display?: string;
}

/** Alias for `ChartStep` for semantic clarity in interactive waterfall callers. */
export type StepItem = ChartStep;

export interface StepsChartProps extends VizValueProps {
  steps: readonly ChartStep[];
  /** Makes every waterfall step clickable with keyboard focus and pointer feedback. */
  onSelect?: (step: StepItem, index: number) => void;
  /** Optional index of the currently selected step. */
  selected?: number | null;
}

const TOP = 26;
const ROW = 42;

/** Pure geometry builder for StepsChart (exported for unit tests). */
export function buildStepsDrawing(
  width: number,
  height: number,
  {
    steps,
    format,
    onSelect,
    selected,
  }: Pick<StepsChartProps, 'steps' | 'format' | 'onSelect' | 'selected'>,
): VizDrawing {
  const show = format ?? money;
  const write = (s: ChartStep) =>
    s.display ??
    (s.kind === 'total'
      ? show(safe(s.value))
      : s.value === 0
        ? show(0)
        : `${s.value > 0 ? '+' : '−'}${show(Math.abs(safe(s.value)))}`);

  let run = 0;
  const blocks = steps.map((s) => {
    const before = s.kind === 'total' ? 0 : run;
    run = s.kind === 'total' ? safe(s.value) : run + safe(s.value);
    return {
      ...s,
      before,
      after: run,
      low: Math.min(before, run),
      high: Math.max(before, run),
      text: write(s),
    };
  });

  const n = blocks.length;
  const high = maxOf(blocks.map((b) => b.high));
  const low = minOf(blocks.map((b) => b.low));
  const span = high - low || 1;
  const slot = width / n;
  const names = blocks.map((b) => wrap(b.label, slot - 8, slot < 110 ? 3 : 2));
  const cut = width < 480 && names.some((l) => l[l.length - 1]?.endsWith('…'));
  const down = cut || slot < Math.max(60, ...blocks.map((b) => textWidth(b.text, 600) + 6));
  const hasSelected = selected !== undefined && selected !== null;

  const point = (i: number, x: number, y: number) => {
    const b = blocks[i];
    return {
      x,
      y,
      title: b.label,
      rows: [
        { label: b.kind === 'total' ? 'Total' : 'Change', value: b.text, color: b.color },
        ...(b.kind === 'change' ? [{ label: 'Running total', value: show(b.after) }] : []),
      ],
      ...(onSelect ? { note: 'Select to inspect' } : {}),
    };
  };

  if (down) {
    const x = (v: number) => ((v - low) / span) * width;
    return {
      count: n,
      start: selected ?? 0,
      height: n * ROW,
      hit: (_px, py) => clamp(Math.floor(py / ROW), 0, n - 1),
      point: (i) => point(i, x(blocks[i].high), i * ROW + 24),
      mark: (i) => (
        <rect x={0} y={i * ROW + 1} width={width} height={ROW - 4} rx={8} fill="var(--plot)" opacity={0.07} />
      ),
      control: onSelect
        ? (i) => ({
            rect: { x: 0, y: i * ROW + 1, w: width, h: ROW - 4 },
            onSelect: () => onSelect(steps[i], i),
            pressed: selected === i,
            radius: 8,
          })
        : undefined,
      svg: blocks.map((b, i) => {
        const w = Math.max(3, x(b.high) - x(b.low));
        const at = Math.min(x(b.low), width - w);
        return (
          <g
            key={b.id}
            style={{ opacity: !hasSelected || selected === i ? undefined : 0.38 }}
            className="viz-cell-transition"
          >
            <text x={0} y={i * ROW + 17} className="fill-ink text-small">
              {fit(b.label, width - textWidth(b.text, 600, 13) - 12, 400, 13)}
            </text>
            <text x={width} y={i * ROW + 17} textAnchor="end" className="fill-secondary-ink text-small font-semibold">
              {b.text}
            </text>
            <rect x={0} y={i * ROW + 25} width={width} height={10} rx={5} className="fill-well" />
            <rect
              className="viz-grow-x"
              style={{
                ...delay(stagger(i, n, 90, 350)),
                transformOrigin: `${b.after >= b.before ? at : at + w}px 0`,
              }}
              x={at}
              y={i * ROW + 25}
              width={w}
              height={10}
              rx={Math.min(5, w / 2)}
              fill={b.color}
            />
          </g>
        );
      }),
    };
  }

  const foot = 12 + 15 * Math.max(...names.map((l) => l.length));
  const bottom = height - foot;
  const y = (v: number) => bottom - ((v - low) / span) * (bottom - TOP);
  const wide = Math.min(74, slot * 0.62);
  const at = (i: number) => slot * (i + 0.5);
  return {
    count: n,
    start: selected ?? 0,
    hit: (px) => clamp(Math.floor(px / slot), 0, n - 1),
    point: (i) => point(i, at(i), y(blocks[i].high)),
    mark: (i) => (
      <rect
        x={at(i) - slot / 2 + 2}
        y={TOP - 20}
        width={slot - 4}
        height={bottom - TOP + 20}
        rx={8}
        fill="var(--plot)"
        opacity={0.07}
      />
    ),
    control: onSelect
      ? (i) => ({
          rect: { x: at(i) - slot / 2 + 2, y: TOP - 20, w: slot - 4, h: height - (TOP - 20) },
          onSelect: () => onSelect(steps[i], i),
          pressed: selected === i,
          radius: 8,
        })
      : undefined,
    svg: (
      <>
        <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-line-strong" />
        {blocks.map((b, i) => {
          const h = Math.max(3, y(b.low) - y(b.high));
          const top = Math.min(y(b.high), y(b.low) - h);
          return (
            <g
              key={b.id}
              style={{ opacity: !hasSelected || selected === i ? undefined : 0.38 }}
              className="viz-cell-transition"
            >
              <rect
                className="viz-grow-y"
                style={{
                  ...delay(stagger(i, n, 90, 400)),
                  transformOrigin: `0 ${b.after >= b.before ? top + h : top}px`,
                }}
                x={at(i) - wide / 2}
                y={top}
                width={wide}
                height={h}
                rx={Math.min(6, h / 2)}
                fill={b.color}
              />
              {i < n - 1 && (
                <line
                  className="viz-fade stroke-line-strong"
                  x1={at(i) + wide / 2}
                  x2={at(i + 1) - wide / 2}
                  y1={y(b.after)}
                  y2={y(b.after)}
                  strokeDasharray="3 3"
                />
              )}
              <g className="viz-fade" style={delay(250 + stagger(i, n, 90, 450))}>
                <Note x={at(i)} y={top - 8}>
                  {b.text}
                </Note>
              </g>
              {names[i].map((t, k) => (
                <text
                  key={k}
                  x={at(i)}
                  y={bottom + 17 + k * 15}
                  textAnchor="middle"
                  className="fill-muted text-caption"
                >
                  {t}
                </text>
              ))}
            </g>
          );
        })}
      </>
    ),
  };
}

/** How one total turns into another. On a narrow screen the steps run downwards. */
export function StepsChart({ steps, onSelect, selected, format, tickFormat: _, ...frame }: StepsChartProps) {
  return (
    <VizFrame
      name="StepsChart"
      height={260}
      {...frame}
      empty={steps.length === 0}
      draw={(width, height) => buildStepsDrawing(width, height, { steps, format, onSelect, selected })}
    />
  );
}
