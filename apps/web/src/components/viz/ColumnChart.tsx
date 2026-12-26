import { useUiWords } from '../ui/words';
import { trimRows } from './HoverCard';
import { VizFrame, type VizValueProps } from './VizFrame';
import { YAxis, XLabels, Note, delay, gutter, stagger, tint, yOf } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, overlaps, safe, type Rect } from './scale';
import { axisFor, money, spacedLabels, textWidth, wrap } from './text';

export interface ColumnSeries {
  id: string;
  label: string;
  values: readonly number[];
  color: string;
}

export interface ColumnChartProps extends VizValueProps {
  x: readonly string[];
  series: readonly ColumnSeries[];
  /** Puts the series on top of each other. Without it they stand side by side. */
  stacked?: boolean;
  /** A pale full-height column behind each one, which helps when most are empty. */
  track?: boolean;
  /** Columns to draw paler, for example weekends. */
  mutedIndexes?: readonly number[];
  /** Writes the total above each column, or your own text for it. */
  topLabels?: boolean | ((index: number) => string);
  /** Makes every column a button. */
  onSelect?: (index: number) => void;
  selected?: number | null;
  /** Leaves out the numbers on the left, for a few columns that carry `topLabels`. */
  hideAxis?: boolean;
  /** Longer names for the hover card, one per column. */
  titles?: readonly string[];
  /** Optional horizontal dashed reference threshold drawn across the plot area. */
  referenceLine?: { value: number; label: string; color?: string };
  /** Optional per-column fill resolver (muted tint still applies on `mutedIndexes`). */
  barColor?: (index: number, value: number) => string;
}

const RIGHT = 8;

export interface ColumnChartDrawOptions {
  x: readonly string[];
  series: readonly ColumnSeries[];
  stacked?: boolean;
  track?: boolean;
  mutedIndexes?: readonly number[];
  topLabels?: boolean | ((index: number) => string);
  onSelect?: (index: number) => void;
  selected?: number | null;
  hideAxis?: boolean;
  titles?: readonly string[];
  referenceLine?: { value: number; label: string; color?: string };
  barColor?: (index: number, value: number) => string;
  format?: VizValueProps['format'];
  tickFormat?: VizValueProps['tickFormat'];
  totalWord?: string;
}

/** Pure SVG builder for `ColumnChart`, exported so chart unit tests can assert exact SVG geometry. */
export function buildColumnChartDrawing(
  {
    x,
    series,
    stacked,
    track,
    mutedIndexes,
    topLabels,
    onSelect,
    selected,
    hideAxis,
    titles,
    referenceLine,
    barColor,
    format,
    tickFormat,
    totalWord = 'Total',
  }: ColumnChartDrawOptions,
  width: number,
  height: number,
) {
  const show = format ?? money;
  const n = x.length;
  const muted = new Set(mutedIndexes);
  const side = !stacked && series.length > 1;
  const up = x.map((_, i) => series.reduce((a, s) => (side ? Math.max(a, safe(s.values[i])) : a + Math.max(0, safe(s.values[i]))), 0));
  const down = x.map((_, i) => series.reduce((a, s) => (side ? Math.min(a, safe(s.values[i])) : a + Math.min(0, safe(s.values[i]))), 0));
  const maxUp = maxOf(up);
  const refVal =
    referenceLine && Number.isFinite(referenceLine.value) && referenceLine.value > 0
      ? referenceLine.value
      : null;
  const showRefLine = refVal !== null && (maxUp === 0 || refVal <= maxUp * 4);
  const rawValues = series.flatMap((s) => s.values);
  const axis = axisFor(format, showRefLine && refVal !== null ? [...rawValues, refVal] : rawValues, tickFormat);
  const scaleTop = Math.max(maxUp * 1.02, showRefLine && refVal !== null ? refVal * 1.08 : 0);
  const scale = niceScale(minOf(down), scaleTop, { ...axis.nice, count: height < 140 ? 3 : 4 });
  const ticks = hideAxis ? [] : labelTicks(scale, axis.write);
  const left = hideAxis ? 0 : gutter(ticks);
  const right = width - (hideAxis ? 0 : RIGHT);
  const slot = (right - left) / n;
  const at = (i: number) => left + slot * (i + 0.5);

  // A few long names get two lines. Many short ones, such as days, are thinned out instead.
  const longest = Math.max(...x.map((t) => textWidth(t)));
  const folded = n <= 8 && longest > slot - 2 && longest > 62 && x.some((t) => t.includes(' ') || longest > 90);
  const names = folded ? x.map((t) => wrap(t, slot - 4, 2)) : null;
  const foot = names?.some((l) => l.length > 1) ? 40 : 26;
  const top = topLabels ? 24 : 12;
  const bottom = height - foot;
  const y = yOf(scale, top, bottom);
  const base = y(0);

  const wide = Math.min(side ? 68 : 34, Math.max(1, slot * (n > 120 ? 0.85 : 0.66)));
  const each = side ? wide / series.length : wide;
  const minBarH = side || series.length === 1 ? 4 : 1.5;

  const bars = x.map((_, i) => {
    let above = 0;
    let below = 0;
    return (
      <g
        key={i}
        className="viz-grow-y"
        style={{
          ...delay(stagger(i, n, 16, 320)),
          transformOrigin: `0 ${base}px`,
          opacity: selected === undefined || selected === null || selected === i ? undefined : 0.35,
        }}
      >
        {series.map((s, j) => {
          const v = safe(s.values[i]);
          if (v === 0) return null;
          const from = side ? 0 : v > 0 ? above : below;
          if (v > 0) above += v;
          else below += v;
          const y0 = y(from);
          const y1 = y(from + v);
          const h = Math.max(minBarH, Math.abs(y1 - y0) - (!side && series.length > 1 && series.length <= 8 ? 1.5 : 0));
          const w = Math.max(0.75, each - (side && each > 4 ? 1.5 : 0));
          const baseColor = barColor ? barColor(i, v) : s.color;
          return (
            <rect
              key={s.id}
              x={at(i) - wide / 2 + (side ? j * each : 0)}
              y={v > 0 ? y0 - h : y0}
              width={w}
              height={h}
              rx={Math.min(4, h / 2, w / 2)}
              fill={muted.has(i) ? tint(baseColor, 40) : baseColor}
            />
          );
        })}
      </g>
    );
  });

  const barTopY = (i: number) => (up[i] > 0 ? Math.min(y(up[i]), base - minBarH) : y(up[i]));

  const kept: Array<{ i: number; box: Rect; text: string }> = [];
  if (topLabels) {
    const order = x.map((_, i) => i).sort((a, b) => up[b] - up[a]);
    for (const i of order) {
      const text = typeof topLabels === 'function' ? topLabels(i) : up[i] > 0 ? show(up[i]) : '';
      if (!text) continue;
      const w = textWidth(text, 600);
      const topY = barTopY(i);
      const box = { x: clamp(at(i) - w / 2, 0, Math.max(0, width - w)), y: topY - 19, w, h: 14 };
      const hidesColumn = x.some((_, k) => k !== i && Math.abs(at(k) - box.x - w / 2) < w / 2 + wide / 2 && up[k] > 0 && barTopY(k) < box.y + 16);
      if (!hidesColumn && !kept.some((k) => overlaps(k.box, box, 4))) kept.push({ i, box, text });
    }
  }

  return {
    count: n,
    start: selected ?? n - 1,
    hit: (px: number) => clamp(Math.floor((px - left) / slot), 0, n - 1),
    point: (i: number) => ({
      x: at(i),
      y: y(up[i]),
      title: titles?.[i] ?? x[i],
      ...trimRows(
        series.map((s) => {
          const v = safe(s.values[i]);
          return {
            label: s.label,
            value: show(v),
            color: barColor ? barColor(i, v) : s.color,
            sort: v,
          };
        }),
      ),
      ...(series.length > 1 && series.length <= 8 && stacked
        ? {
            rows: [
              ...series.map((s) => {
                const v = safe(s.values[i]);
                return { label: s.label, value: show(v), color: barColor ? barColor(i, v) : s.color };
              }),
              { label: totalWord, value: show(up[i] + down[i]) },
            ],
          }
        : {}),
    }),
    mark: (i: number) => (
      <rect x={at(i) - slot / 2} y={top} width={slot} height={bottom - top} rx={Math.min(6, slot / 2)} fill="var(--plot)" opacity={0.08} />
    ),
    control: onSelect
      ? (i: number) => ({
          rect: { x: at(i) - slot / 2, y: top, w: slot, h: height - top },
          onSelect: () => onSelect(i),
          pressed: selected === i,
        })
      : undefined,
    svg: (
      <>
        {hideAxis ? (
          <line x1={left} x2={right} y1={base} y2={base} className="stroke-line-strong" />
        ) : (
          <YAxis ticks={ticks} y={y} left={left} right={right} />
        )}
        {names ? (
          <g>
            {names.map((lines, i) =>
              lines.map((t, k) => (
                <text key={`${i}-${k}`} x={at(i)} y={bottom + 18 + k * 15} textAnchor="middle" className="fill-muted text-caption">
                  {t}
                </text>
              )),
            )}
          </g>
        ) : (
          <XLabels labels={spacedLabels(x, at, 0, width)} y={height - 6} />
        )}
        {track &&
          x.map((_, i) => (
            <rect key={i} x={at(i) - wide / 2} y={top} width={wide} height={bottom - top} rx={Math.min(6, wide / 2)} className="fill-well" />
          ))}
        {bars}
        {showRefLine && referenceLine && refVal !== null ? (() => {
          const refY = y(refVal);
          const refColor = referenceLine.color ?? 'var(--hot-fill)';
          const tagW = Math.min(right - left, Math.ceil(textWidth(referenceLine.label, 600)) + 14);
          const tagH = 18;
          const tagX = right - tagW;
          const tagY = refY - tagH - 4 >= 2 ? refY - tagH - 4 : refY + 4;
          return (
            <g data-testid="column-chart-reference-line" className="viz-fade">
              <line
                x1={left}
                x2={right}
                y1={refY}
                y2={refY}
                stroke={refColor}
                strokeWidth={1.5}
                strokeDasharray="4 4"
              />
              <rect
                x={tagX}
                y={tagY}
                width={tagW}
                height={tagH}
                rx={4}
                className="fill-card"
                stroke={refColor}
                strokeOpacity={0.45}
                strokeWidth={1}
              />
              <text
                x={right - 7}
                y={tagY + 13}
                textAnchor="end"
                className="text-caption font-semibold"
                style={{ fill: refColor }}
              >
                {referenceLine.label}
              </text>
            </g>
          );
        })() : null}
        {kept.map(({ i, box, text }) => (
          <g key={i} className="viz-fade">
            <Note x={box.x + box.w / 2} y={barTopY(i) - 7}>
              {text}
            </Note>
          </g>
        ))}
      </>
    ),
  };
}

/** Columns side by side, in one or more colours. */
export function ColumnChart({
  x,
  series,
  stacked,
  track,
  mutedIndexes,
  topLabels,
  onSelect,
  selected,
  hideAxis,
  titles,
  referenceLine,
  barColor,
  format,
  tickFormat,
  ...frame
}: ColumnChartProps) {
  const words = useUiWords();
  const show = format ?? words.money ?? money;
  const n = x.length;

  return (
    <VizFrame
      name="ColumnChart"
      height={240}
      {...frame}
      empty={n === 0 || series.length === 0}
      draw={(width, height) =>
        buildColumnChartDrawing(
          {
            x,
            series,
            stacked,
            track,
            mutedIndexes,
            topLabels,
            onSelect,
            selected,
            hideAxis,
            titles,
            referenceLine,
            barColor,
            format: show,
            tickFormat,
            totalWord: words.total,
          },
          width,
          height,
        )
      }
    />
  );
}
