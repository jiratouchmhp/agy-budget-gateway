import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { YAxis, gutter, tint } from './parts';
import { clamp, labelTicks, maxOf, niceScale, overlaps, safe, type Rect } from './scale';
import { fit, textWidth, wrap, type Format } from './text';

/** A straight line: its value where the axis starts, and what every step to the right adds. */
export interface CrossoverLine {
  id: string;
  /** Written at the end of the line, for example "Hydrogen · High". Breaks at the dot when there is little room. */
  label: string;
  color: string;
  start: number;
  slope: number;
  /** Drawn a little thicker, for the one that matters most. */
  strong?: boolean;
  /** `false` keeps a line out of the drawing. The strip and the reading still name it where it is lowest. */
  drawn?: boolean;
}

/** The part of the axis on which one line is the lowest. */
export interface CrossoverSpan {
  id: string;
  from: number;
  to: number;
}

/** One crossing marker on the chart. */
export interface CrossoverMark {
  at: number;
  text: string;
  /** Drawn slightly larger as the main crossing named in the title. */
  primary?: boolean;
}

export interface CrossoverChartProps extends VizBaseProps {
  lines: readonly CrossoverLine[];
  /** Who is lowest along the strip, typically from the drawn lines only. */
  lowest: readonly CrossoverSpan[];
  /** Full lowest envelope (including undrawn lines) for hover readings when it differs from `lowest`. */
  allLowest?: readonly CrossoverSpan[];
  /** Single crossing marker (kept for compatibility; prefer `marks`). */
  mark?: CrossoverMark | null;
  /** Crossing markers to draw along the lower envelope. */
  marks?: readonly CrossoverMark[];
  /** Length of the axis. It is read in whole steps. */
  end: number;
  xLabel: string;
  /** One word next to the strip, for example "cheapest". */
  lowestLabel: string;
  yFormat: Format;
  yTickFormat?: Format;
  /** Title of the hover card at one place. */
  readTitle: (x: number) => string;
}

export interface PlacedBlock {
  id: string;
  lines: string[];
  box: Rect;
}

export interface CrossoverDrawing extends VizDrawing {
  /** Names at the end of the lines. */
  names: PlacedBlock[];
  /** Primary crossing label box, if any. */
  markBox: Rect | null;
  /** Every placed crossing label box, primary first. */
  markBoxes: Rect[];
  strip: Array<{ id: string; x: number; w: number; text: string }>;
  plot: Rect;
}

const TOP = 14;
const STRIP = 22;
const STRIP_GAP = 9;
const FOOT = STRIP_GAP + STRIP + 40;
const LINE_H = 15;
const LABEL_GAP = 11;
const RIGHT_PAD = 6;
const MIN_PLOT = 72;

/** Darkens light-mode accents and lifts dark-mode accents enough for small labels on both card and tinted strip. */
const readable = (color: string) => `color-mix(in srgb, ${color} 60%, var(--ink))`;

/** Small safety margin over canvas measurement so SVG labels never clip under bold or fallback fonts. */
const measure = (text: string, weight = 400) => Math.ceil(textWidth(text, weight) * 1.04) + 2;
const rawBudget = (px: number) => Math.max(16, Math.floor((px - 2) / 1.04));

/** Pushes blocks apart until none touch, and keeps them between `top` and `bottom`. */
function settle(blocks: Array<{ y: number; h: number; top: number }>, top: number, bottom: number, gap: number) {
  const sorted = [...blocks].sort((a, b) => a.y - b.y);
  const totalH = sorted.reduce((sum, b) => sum + b.h, 0);
  const step = sorted.length > 1 ? Math.min(gap, Math.max(1, (bottom - top - totalH) / (sorted.length - 1))) : gap;
  let edge = top;
  for (const b of sorted) {
    b.top = Math.max(b.y - b.h / 2, edge);
    edge = b.top + b.h + step;
  }
  let floor = bottom;
  for (const b of [...sorted].reverse()) {
    b.top = Math.min(b.top, floor - b.h);
    floor = b.top - step;
  }
  let cap = top;
  for (const b of sorted) {
    b.top = Math.max(b.top, cap);
    cap = b.top + b.h + step;
  }
}

/** Shortens a single-word model name like "Hydrogen" to "Hyd." when unambiguous, so strip labels keep a model name. */
function shortModelName(name: string, allNames: readonly string[]): string {
  if (!/^[A-Za-z]{5,}$/.test(name)) return '';
  for (const len of [3, 4]) {
    if (len >= name.length - 1) return '';
    const prefix = name.slice(0, len).toLowerCase();
    const clashes = allNames.some((other) => other !== name && other.toLowerCase().startsWith(prefix));
    if (!clashes) return `${name.slice(0, len)}.`;
  }
  return '';
}

/** Pure geometry behind CrossoverChart, exported for unit tests. */
export function buildCrossoverDrawing(
  width: number,
  height: number,
  {
    lines,
    lowest,
    allLowest,
    end,
    mark,
    marks,
    xLabel,
    lowestLabel,
    yFormat,
    yTickFormat,
    readTitle,
  }: Omit<CrossoverChartProps, keyof VizBaseProps>,
): CrossoverDrawing {
  const drawn = lines.filter((l) => l.drawn !== false);
  const byId = new Map(lines.map((l) => [l.id, l]));
  const valueAt = (l: CrossoverLine, x: number) => safe(l.start) + safe(l.slope) * x;
  const bottom = height - FOOT;
  const scale = niceScale(0, maxOf(drawn.map((l) => valueAt(l, end))), { count: bottom - TOP < 150 ? 3 : 4 });
  const ticks = labelTicks(scale, yTickFormat ?? yFormat);
  const left = gutter(ticks);

  // The name on one line with the amount below it, or wrapped so the right-side labels never clip past `width`.
  const avail = Math.max(40, width - left - MIN_PLOT - LABEL_GAP - RIGHT_PAD);
  const oneLine = Math.min(avail, width * 0.3);
  const most = Math.min(avail, width * 0.36);
  const amount = (l: CrossoverLine) => yFormat(valueAt(l, end));
  const whole = drawn.every((l) => measure(l.label, 700) <= oneLine && measure(amount(l), 600) <= avail);
  const written = drawn.map((l) => {
    const costText = amount(l);
    if (whole) return [l.label, costText];
    const [name, ...rest] = l.label.split(' · ');
    const head = wrap(name, rawBudget(most), 2, 700);
    const tail = [...rest, costText].join(' ');
    if (measure(tail, 600) <= most || rest.length === 0) return [...head, fit(tail, rawBudget(avail), 600)];
    return [...head, fit(rest.join(' '), rawBudget(most), 700), fit(costText, rawBudget(avail), 600)];
  });
  const stripNote = fit(lowestLabel, rawBudget(avail));
  const labelWidth = Math.min(
    avail,
    Math.max(
      measure(stripNote),
      ...written.flatMap((texts) => texts.map((t, i) => measure(t, i === texts.length - 1 ? 600 : 700))),
    ),
  );
  const right = Math.max(left + MIN_PLOT, width - labelWidth - LABEL_GAP - RIGHT_PAD);
  const plotW = Math.max(1, right - left);

  const atX = (v: number) => left + (clamp(v, 0, end) / (end || 1)) * plotW;

  // Compute strip labels first so any narrow unlabeled segment reserves one clean key row below the axis.
  const parts = lowest.flatMap((s) => {
    const line = byId.get(s.id);
    if (!line || line.drawn === false) return [];
    const x = atX(s.from) + (s.from > 0 ? 1 : 0);
    const w = atX(s.to) - (s.to < end ? 1 : 0) - x;
    return w > 0 ? [{ id: s.id, line, x, w, from: s.from, to: s.to }] : [];
  });
  const firstWord = (l: CrossoverLine) => l.label.split(' · ')[0];
  const stripModels = [...new Set(parts.map((p) => firstWord(p.line)))];
  const strip = parts.map((p) => {
    const [name, level] = p.line.label.split(' · ');
    const alone = parts.filter((o) => firstWord(o.line) === name).length === 1;
    const abbr = !alone && level ? shortModelName(name, stripModels) : '';
    // Never fall back to a bare effort word ("High", "XHigh") without its model name.
    const text =
      [p.line.label, alone ? name : '', abbr && level ? `${abbr} · ${level}` : ''].find(
        (t) => t && textWidth(t, 600) <= p.w - 10,
      ) ?? '';
    return { ...p, text };
  });
  const unlabeled = strip.filter((p) => !p.text);
  const keyItems = unlabeled.map((p) => {
    const fromM = Math.round(p.from);
    const toM = Math.max(fromM + 1, Math.round(p.to));
    const range = fromM === 0 ? `0 to ${toM} min` : `${fromM} to ${toM} min`;
    return { id: `${p.id}:${p.from}`, color: p.line.color, text: `${range}: ${p.line.label}` };
  });
  const keyGap = 14;
  const keyRow = (() => {
    let cursor = left;
    return keyItems.map((item) => {
      const text = fit(item.text, Math.max(80, width - left - 18), 500);
      const itemW = 12 + textWidth(text, 500);
      const placed = { ...item, text, x: cursor, w: itemW };
      cursor += itemW + keyGap;
      return placed;
    });
  })();
  const extraFoot = keyRow.length > 0 ? 18 : 0;
  const plotBottom = bottom - extraFoot;
  const atY = (v: number) => plotBottom - ((v - scale.min) / (scale.max - scale.min || 1)) * (plotBottom - TOP);

  const blocks = drawn.map((l, i) => ({ id: l.id, lines: written[i], y: atY(valueAt(l, end)), h: written[i].length * LINE_H, top: 0 }));
  settle(blocks, 0, plotBottom + 6, 5);
  const names: PlacedBlock[] = blocks.map((b) => ({
    id: b.id,
    lines: b.lines,
    box: { x: right + LABEL_GAP, y: b.top, w: labelWidth, h: b.h },
  }));

  // Only place crossing markers that stay inside the axis and are far enough apart not to stack dots.
  const rawMarks = (marks ?? (mark ? [{ ...mark, primary: true }] : [])).filter((m) => m.at > 1e-6 && m.at < end - 1e-6);
  const orderedMarks = [...rawMarks].sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false) || a.at - b.at);
  const visibleMarks: Array<CrossoverMark & { x: number; y: number }> = [];
  for (const m of orderedMarks) {
    const x = atX(m.at);
    if (visibleMarks.some((prev) => Math.abs(prev.x - x) < 18)) continue;
    const minVal = drawn.length > 0 ? Math.min(...drawn.map((l) => valueAt(l, m.at))) : 0;
    visibleMarks.push({ ...m, x, y: atY(minVal) });
  }
  const primaryMark = visibleMarks.find((m) => m.primary) ?? visibleMarks[0] ?? null;
  const after = primaryMark ? lowest.findIndex((s) => Math.abs(s.from - primaryMark.at) < 1e-6 && s.from > 0) : -1;
  const pair = after > 0 ? [byId.get(lowest[after - 1].id), byId.get(lowest[after].id)] : [];
  const [before, next] = pair.every((l) => l && l.drawn !== false) ? pair : [];

  const markMaxY = Math.max(1, plotBottom - 16);
  const touches = (b: Rect) =>
    drawn.some((l) => {
      const [y1, y2] = [atY(valueAt(l, ((b.x - left) / plotW) * end)), atY(valueAt(l, ((b.x + b.w - left) / plotW) * end))];
      return Math.min(y1, y2) < b.y + b.h + 1 && Math.max(y1, y2) > b.y - 1;
    });
  const allDots: Rect[] = visibleMarks.map((m) => ({ x: m.x - 6, y: m.y - 6, w: 12, h: 12 }));
  const placedBoxes: Rect[] = [];
  const placedMarks = visibleMarks.map((m) => {
    const mw = measure(m.text, 700);
    const candidates: Rect[] = [
      [m.x - mw / 2, m.y - 25],
      [m.x + 8, m.y - 23],
      [m.x - mw - 8, m.y - 23],
      [m.x + 9, m.y + 9],
      [m.x - mw - 9, m.y + 9],
      [m.x + 11, m.y - 7.5],
      [m.x - mw - 11, m.y - 7.5],
      [m.x + 4, m.y - 38],
      [m.x - mw - 4, m.y - 38],
    ].map(([x, y]): Rect => ({
      x: clamp(x, left + 3, Math.max(left + 3, right - mw - 2)),
      y: clamp(y, 1, markMaxY),
      w: mw,
      h: 15,
    }));
    const ranked = candidates
      .map((box, i) => ({
        box,
        score:
          (allDots.some((dot) => overlaps(box, dot, 2)) ? 100 : 0) +
          (placedBoxes.some((prev) => overlaps(box, prev, 3)) ? 80 : 0) +
          (touches(box) ? 20 : 0) +
          i,
      }))
      .sort((a, b) => a.score - b.score);
    const box = ranked[0].box;
    placedBoxes.push(box);
    return { ...m, box };
  });
  const markBox = placedMarks[0]?.box ?? null;

  const stripTop = plotBottom + STRIP_GAP;

  const hoverLowest = allLowest ?? lowest;
  const read = (i: number) => {
    const here = hoverLowest.find((s) => i >= s.from && i <= s.to)?.id;
    return lines
      .filter((l) => l.drawn !== false || l.id === here)
      .map((l) => ({ l, v: valueAt(l, i) }))
      .sort((a, b) => a.v - b.v);
  };
  const xTicks = niceScale(0, end, { count: 3, whole: true }).ticks.filter((v) => v <= end);
  const title = textWidth(xLabel);
  const titleX = title <= right - left ? (left + right) / 2 : clamp((left + right) / 2, title / 2, width - title / 2);

  return {
    names,
    markBox,
    markBoxes: placedBoxes,
    strip: strip.map(({ id, x, w, text }) => ({ id, x, w, text })),
    plot: { x: left, y: TOP, w: right - left, h: plotBottom - TOP },
    count: end + 1,
    start: primaryMark ? clamp(Math.round(primaryMark.at), 0, end) : 0,
    hit: (x) => (x < left - 10 || x > right + 6 ? null : clamp(Math.round(((x - left) / plotW) * end), 0, end)),
    point: (i) => {
      const rows = read(i);
      return {
        x: atX(i),
        y: atY(rows[rows.length - 1]?.v ?? 0),
        title: readTitle(i),
        rows: rows.map(({ l, v }) => ({ label: l.label, value: yFormat(v), color: l.color })),
      };
    },
    mark: (i) => (
      <g>
        <line x1={atX(i)} x2={atX(i)} y1={TOP - 4} y2={stripTop + STRIP} className="stroke-line-strong" strokeWidth={1.25} />
        {drawn.map((l) => (
          <circle key={l.id} cx={atX(i)} cy={atY(valueAt(l, i))} r={4.5} fill={l.color} className="stroke-card" strokeWidth={2} />
        ))}
      </g>
    ),
    svg: (
      <>
        <YAxis ticks={ticks} y={atY} left={left} right={right} />
        {primaryMark && before && next && (
          <path
            className="viz-fade"
            d={`M${primaryMark.x} ${primaryMark.y}L${right} ${atY(valueAt(before, end))}L${right} ${atY(valueAt(next, end))}Z`}
            fill={next.color}
            fillOpacity={0.13}
          />
        )}
        <g className="viz-reveal">
          {[...drawn].sort((a, b) => Number(a.strong ?? false) - Number(b.strong ?? false)).map((l) => (
            <line
              key={l.id}
              data-line={l.id}
              x1={left}
              y1={atY(valueAt(l, 0))}
              x2={right}
              y2={atY(valueAt(l, end))}
              stroke={l.color}
              strokeWidth={l.strong ? 3 : 2.25}
              strokeLinecap="round"
            />
          ))}
        </g>
        {names.map((b) => {
          const line = byId.get(b.id)!;
          return (
            <text key={b.id} className="viz-fade text-caption" style={{ fill: readable(line.color) }}>
              {b.lines.map((text, i) => (
                <tspan key={i} x={b.box.x} y={b.box.y + 11.5 + i * LINE_H} className={i === b.lines.length - 1 ? 'font-semibold' : 'font-bold'}>
                  {text}
                </tspan>
              ))}
            </text>
          );
        })}
        <g className="viz-fade" data-strip="">
          {strip.map((p) => (
            <g key={`${p.id}:${p.from}`}>
              <rect x={p.x} y={stripTop} width={p.w} height={STRIP} rx={Math.min(6, p.w / 2)} style={{ fill: tint(p.line.color, 26) }} />
              <rect x={p.x} y={stripTop} width={p.w} height={STRIP} rx={Math.min(6, p.w / 2)} fill="none" style={{ stroke: tint(p.line.color, 60) }} />
              {p.text && (
                <text x={p.x + p.w / 2} y={stripTop + 15} textAnchor="middle" className="text-caption font-semibold" style={{ fill: readable(p.line.color) }}>
                  {p.text}
                </text>
              )}
            </g>
          ))}
          <text x={right + LABEL_GAP} y={stripTop + 15} className="fill-muted text-caption">
            {stripNote}
          </text>
        </g>
        {placedMarks.map((m) => (
          <g key={`${m.at}:${m.text}`} className="viz-fade" data-crossing={m.text}>
            <line
              x1={m.x}
              x2={m.x}
              y1={m.y}
              y2={stripTop - 2}
              className={m.primary ? 'stroke-secondary-ink' : 'stroke-muted'}
              strokeWidth={1.25}
              strokeDasharray="3 3"
            />
            <circle
              cx={m.x}
              cy={m.y}
              r={m.primary ? 5.5 : 4.5}
              className={m.primary ? 'fill-card stroke-secondary-ink' : 'fill-card stroke-mid'}
              strokeWidth={m.primary ? 2 : 1.75}
            />
            <text
              x={m.box.x}
              y={m.box.y + 11.5}
              className={m.primary ? 'viz-halo fill-secondary-ink text-caption font-bold' : 'viz-halo fill-mid text-caption font-semibold'}
            >
              {m.text}
            </text>
          </g>
        ))}
        {xTicks.map((v) => (
          <text key={v} x={atX(v)} y={stripTop + STRIP + 16} textAnchor="middle" className="fill-muted text-caption">
            {v}
          </text>
        ))}
        <text x={titleX} y={stripTop + STRIP + 33} textAnchor="middle" className="fill-muted text-caption">
          {fit(xLabel, width)}
        </text>
        {keyRow.length > 0 && (
          <g data-strip-key="" className="viz-fade">
            {keyRow
              .filter((item) => item.x + item.w <= width - 2 || item.x === left)
              .map((item) => (
                <g key={item.id} transform={`translate(${item.x} ${height - 4})`}>
                  <rect x={0} y={-8} width={8} height={8} rx={2.5} style={{ fill: tint(item.color, 34), stroke: tint(item.color, 72) }} />
                  <text x={12} y={-0.5} className="fill-muted text-caption">
                    {item.text}
                  </text>
                </g>
              ))}
          </g>
        )}
      </>
    ),
  };
}

/** Straight lines that cross, with a strip under the axis that says which one is lowest at each point. */
export function CrossoverChart({ label, height = 280, table, header, className, testId, ...rest }: CrossoverChartProps) {
  return (
    <VizFrame
      name="CrossoverChart"
      label={label}
      height={height}
      table={table}
      header={header}
      className={className}
      testId={testId}
      empty={rest.lines.length === 0}
      draw={(width, h) => buildCrossoverDrawing(width, h, rest)}
    />
  );
}
