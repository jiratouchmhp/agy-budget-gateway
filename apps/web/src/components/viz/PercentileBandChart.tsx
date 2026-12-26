import { useMemo } from 'react';
import { formatLatency } from '../../utils/format';
import { SERIES_COLORS } from '../ui/colors';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { BASE_LABEL, Dot, Note, XLabels, YAxis, delay, gutter, stagger, yOf } from './parts';
import { clamp, labelTicks, maxOf, niceScale, safe, smoothPath, total, type Pt } from './scale';
import { count, fit, placeLabels, spacedLabels, textWidth, type Format } from './text';

export interface PercentileSegment {
  id: string;
  label: string;
  value: number;
  color?: string;
}

export interface PercentileTimeseriesPoint {
  label: string;
  p50: number | null;
  p95: number | null;
  p99?: number | null;
  /** Optional stacked latency decomposition bars (e.g. budget check, prompt protection, upstream). */
  segments?: readonly PercentileSegment[];
}

export interface PercentileHorizontalItem {
  id: string;
  label: string;
  subtitle?: string;
  p50: number | null;
  p95: number | null;
  p99?: number | null;
  /** Optional volume count displayed in the hover card. */
  count?: number;
  color?: string;
}

export type PercentileBandChartProps = VizBaseProps & {
  format?: Format;
  tickFormat?: Format;
  /** Optional reference budget/SLO latency line. */
  target?: { value: number; label: string; color?: string };
  /** Override legend/row names (defaults: Typical, Slowest 5%, Slowest 1%). */
  labels?: { p50?: string; p95?: string; p99?: string };
} & (
  | {
      mode: 'timeseries';
      points: readonly PercentileTimeseriesPoint[];
      items?: never;
      onSelect?: never;
      selectedId?: never;
    }
  | {
      mode: 'horizontal';
      items: readonly PercentileHorizontalItem[];
      points?: never;
      onSelect?: (id: string) => void;
      selectedId?: string | null;
    }
);

const TOP = 16;
const RIGHT = 12;
const ROW_H = 38;

const defaultLatency: Format = (v) => formatLatency(v);

function isNum(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Pure geometry builder for PercentileBandChart (exported for unit tests). */
export function buildPercentileBandDrawing(
  width: number,
  height: number,
  props:
    | {
        mode: 'timeseries';
        points: readonly PercentileTimeseriesPoint[];
        format?: Format;
        tickFormat?: Format;
        target?: { value: number; label: string; color?: string };
        labels?: { p50?: string; p95?: string; p99?: string };
      }
    | {
        mode: 'horizontal';
        items: readonly PercentileHorizontalItem[];
        format?: Format;
        tickFormat?: Format;
        target?: { value: number; label: string; color?: string };
        labels?: { p50?: string; p95?: string; p99?: string };
        onSelect?: (id: string) => void;
        selectedId?: string | null;
      },
): VizDrawing {
  const show = props.format ?? defaultLatency;
  const tickShow = props.tickFormat ?? show;
  const p50Name = props.labels?.p50 ?? 'Typical';
  const p95Name = props.labels?.p95 ?? 'Slowest 5%';
  const p99Name = props.labels?.p99 ?? 'Slowest 1%';

  if (props.mode === 'timeseries') {
    const { points, target } = props;
    const n = points.length;
    const allVals: number[] = [];
    let hasP99 = false;
    for (const pt of points) {
      if (isNum(pt.p50)) allVals.push(pt.p50);
      if (isNum(pt.p95)) allVals.push(pt.p95);
      if (isNum(pt.p99)) {
        allVals.push(pt.p99);
        hasP99 = true;
      }
      if (pt.segments?.length) {
        allVals.push(total(pt.segments.map((s) => Math.max(0, safe(s.value)))));
      }
    }
    const peak = Math.max(maxOf(allVals) * 1.06, target?.value ?? 0);
    const scale = niceScale(0, peak, { count: height < 150 ? 3 : 4 });
    const ticks = labelTicks(scale, tickShow);
    const left = gutter(ticks);
    const right = width - RIGHT;
    const bottom = height - BASE_LABEL;
    const slot = (right - left) / Math.max(1, n);
    const at = (i: number) =>
      n === 1 ? (left + right) / 2 : left + ((right - left) * i) / (n - 1);
    const y = yOf(scale, TOP, bottom);
    const barW = Math.min(20, Math.max(3, slot * 0.42));

    // Collect contiguous runs for ribbons and curves
    type RibbonRun = { low: Pt[]; mid: Pt[]; high: Pt[] };
    const ribbonRuns: RibbonRun[] = [{ low: [], mid: [], high: [] }];
    const p50Runs: Pt[][] = [[]];
    const p95Runs: Pt[][] = [[]];
    const p99Runs: Pt[][] = [[]];

    points.forEach((pt, i) => {
      const px = at(i);
      const v50 = isNum(pt.p50) ? pt.p50 : null;
      const v95 = isNum(pt.p95) ? pt.p95 : null;
      const v99 = isNum(pt.p99) ? pt.p99 : null;

      if (v50 !== null) p50Runs[p50Runs.length - 1].push([px, y(v50)]);
      else if (p50Runs[p50Runs.length - 1].length > 0) p50Runs.push([]);

      if (v95 !== null) p95Runs[p95Runs.length - 1].push([px, y(v95)]);
      else if (p95Runs[p95Runs.length - 1].length > 0) p95Runs.push([]);

      if (v99 !== null) p99Runs[p99Runs.length - 1].push([px, y(v99)]);
      else if (p99Runs[p99Runs.length - 1].length > 0) p99Runs.push([]);

      const upper = v99 ?? v95;
      if (v50 !== null && upper !== null) {
        const cur = ribbonRuns[ribbonRuns.length - 1];
        cur.low.push([px, y(v50)]);
        cur.mid.push([px, y(v95 ?? upper)]);
        cur.high.push([px, y(upper)]);
      } else if (ribbonRuns[ribbonRuns.length - 1].low.length > 0) {
        ribbonRuns.push({ low: [], mid: [], high: [] });
      }
    });

    const activeRibbons = ribbonRuns.filter((r) => r.low.length > 0);
    const activeP50 = p50Runs.filter((r) => r.length > 0);
    const activeP95 = p95Runs.filter((r) => r.length > 0);
    const activeP99 = p99Runs.filter((r) => r.length > 0);

    const targetColor = target?.color ?? 'var(--warn-fill)';
    const targetY = target ? y(target.value) : 0;

    return {
      count: n,
      start: n - 1,
      hit: (px) =>
        n === 1
          ? 0
          : clamp(Math.round(((px - left) / Math.max(1, right - left)) * (n - 1)), 0, n - 1),
      point: (i) => {
        const pt = points[i];
        const highest = Math.max(
          isNum(pt.p99) ? pt.p99 : 0,
          isNum(pt.p95) ? pt.p95 : 0,
          isNum(pt.p50) ? pt.p50 : 0,
        );
        const rows = [
          ...(hasP99 || isNum(pt.p99)
            ? [{ label: p99Name, value: isNum(pt.p99) ? show(pt.p99) : 'No data', color: 'var(--viz-3)' }]
            : []),
          { label: p95Name, value: isNum(pt.p95) ? show(pt.p95) : 'No data', color: 'var(--viz-2)' },
          { label: p50Name, value: isNum(pt.p50) ? show(pt.p50) : 'No data', color: 'var(--viz-1)' },
          ...(pt.segments ?? [])
            .filter((s) => safe(s.value) > 0)
            .map((s, k) => ({
              label: s.label,
              value: show(safe(s.value)),
              color: s.color ?? SERIES_COLORS[(k + 2) % SERIES_COLORS.length],
            })),
        ];
        return {
          x: at(i),
          y: y(highest),
          title: pt.label,
          rows,
        };
      },
      mark: (i) => {
        const pt = points[i];
        return (
          <>
            <line x1={at(i)} x2={at(i)} y1={TOP} y2={bottom} className="stroke-line-strong" />
            {isNum(pt.p99) && <Dot x={at(i)} y={y(pt.p99)} color="var(--viz-3)" r={3.5} />}
            {isNum(pt.p95) && <Dot x={at(i)} y={y(pt.p95)} color="var(--viz-2)" r={4} />}
            {isNum(pt.p50) && <Dot x={at(i)} y={y(pt.p50)} color="var(--viz-1)" r={4.5} />}
          </>
        );
      },
      svg: (
        <>
          <YAxis ticks={ticks} y={y} left={left} right={right} />
          <XLabels labels={spacedLabels(points.map((p) => p.label), at, left, right)} y={height - 6} />

          {/* Optional stacked latency decomposition bars */}
          {points.map((pt, i) => {
            if (!pt.segments || pt.segments.length === 0) return null;
            let acc = 0;
            return (
              <g
                key={`seg-${i}`}
                className="viz-grow-y"
                style={{ ...delay(stagger(i, n, 12, 240)), transformOrigin: `0 ${bottom}px` }}
              >
                {pt.segments.map((seg, k) => {
                  const val = Math.max(0, safe(seg.value));
                  if (val <= 0) return null;
                  const yBot = y(acc);
                  acc += val;
                  const yTop = y(acc);
                  const h = Math.max(1.5, yBot - yTop);
                  return (
                    <rect
                      key={seg.id}
                      x={at(i) - barW / 2}
                      y={yBot - h}
                      width={barW}
                      height={h}
                      rx={Math.min(3, barW / 2, h / 2)}
                      fill={seg.color ?? SERIES_COLORS[(k + 2) % SERIES_COLORS.length]}
                      fillOpacity={0.32}
                    />
                  );
                })}
              </g>
            );
          })}

          {/* Shaded P50-P99 outer ribbon & P50-P95 inner ribbon */}
          <g className="viz-reveal">
            {activeRibbons.map((run, k) => {
              if (run.low.length === 1) {
                const [px, yLo] = run.low[0];
                const [, yHi] = run.high[0];
                return (
                  <line
                    key={k}
                    x1={px}
                    x2={px}
                    y1={yLo}
                    y2={yHi}
                    stroke="var(--viz-1)"
                    strokeWidth={8}
                    strokeLinecap="round"
                    opacity={0.22}
                  />
                );
              }
              const highPath = smoothPath(run.high);
              const lowPathRev = smoothPath([...run.low].reverse());
              const outerArea = `${highPath}L${lowPathRev.slice(1)}Z`;
              const midPath = smoothPath(run.mid);
              const innerArea = `${midPath}L${lowPathRev.slice(1)}Z`;
              return (
                <g key={k}>
                  <path d={outerArea} fill="var(--viz-1)" fillOpacity={0.14} />
                  {hasP99 && <path d={innerArea} fill="var(--viz-1)" fillOpacity={0.1} />}
                </g>
              );
            })}
          </g>

          {/* Optional p99 dotted boundary */}
          {hasP99 && (
            <g className="viz-reveal" style={delay(90)}>
              {activeP99.map((pts, k) =>
                pts.length === 1 ? (
                  <Dot key={k} x={pts[0][0]} y={pts[0][1]} color="var(--viz-3)" r={3.5} />
                ) : (
                  <path
                    key={k}
                    d={smoothPath(pts)}
                    fill="none"
                    stroke="var(--viz-3)"
                    strokeWidth={1.35}
                    strokeDasharray="2 3"
                    strokeLinecap="round"
                    opacity={0.85}
                  />
                ),
              )}
            </g>
          )}

          {/* p95 dashed curve */}
          <g className="viz-reveal" style={delay(60)}>
            {activeP95.map((pts, k) =>
              pts.length === 1 ? (
                <Dot key={k} x={pts[0][0]} y={pts[0][1]} color="var(--viz-2)" r={4} />
              ) : (
                <path
                  key={k}
                  d={smoothPath(pts)}
                  fill="none"
                  stroke="var(--viz-2)"
                  strokeWidth={2}
                  strokeDasharray="5 4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ),
            )}
          </g>

          {/* Median solid curve */}
          <g className="viz-reveal">
            {activeP50.map((pts, k) =>
              pts.length === 1 ? (
                <Dot key={k} x={pts[0][0]} y={pts[0][1]} color="var(--viz-1)" r={5} />
              ) : (
                <path
                  key={k}
                  d={smoothPath(pts)}
                  fill="none"
                  stroke="var(--viz-1)"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ),
            )}
          </g>

          {/* Optional target threshold */}
          {target && (
            <g className="viz-fade" style={delay(220)}>
              <line
                x1={left}
                x2={right}
                y1={targetY}
                y2={targetY}
                stroke={targetColor}
                strokeWidth={1.5}
                strokeDasharray="4 4"
              />
              <Note
                x={right}
                y={targetY - 6 < TOP + 8 ? targetY + 14 : targetY - 6}
                anchor="end"
                color={targetColor}
              >
                {target.label}
              </Note>
            </g>
          )}
        </>
      ),
    };
  }

  // Horizontal ranked percentile range bars (`p50 dot -- p95 bar -- p99 cap`)
  const { items, target, onSelect, selectedId } = props;
  const n = items.length;
  const allVals = items.flatMap((it) => [
    isNum(it.p50) ? it.p50 : 0,
    isNum(it.p95) ? it.p95 : 0,
    isNum(it.p99) ? it.p99 : 0,
  ]);
  const peak = Math.max(maxOf(allVals) * 1.08, target?.value ?? 0);
  const scale = niceScale(0, peak, { count: width < 440 ? 3 : 4 });
  const xTicks = labelTicks(scale, tickShow);

  const readoutTexts = items.map((it) =>
    isNum(it.p95) ? show(it.p95) : isNum(it.p50) ? show(it.p50) : '—',
  );
  const maxLabelW = Math.max(
    64,
    ...items.map((it) =>
      Math.max(
        textWidth(it.label, 500, 13),
        it.subtitle ? textWidth(it.subtitle, 400, 12) : 0,
      ),
    ),
  );
  const left = clamp(Math.ceil(maxLabelW) + 14, 96, Math.max(104, Math.floor(width * 0.34)));
  const rightMargin = clamp(
    Math.ceil(Math.max(textWidth(p95Name, 600), ...readoutTexts.map((t) => textWidth(t, 600)))) + 12,
    56,
    104,
  );
  const plotRight = Math.max(left + 60, width - rightMargin);
  const headerTop = target ? 24 : 18;
  const computedHeight = headerTop + n * ROW_H + BASE_LABEL;
  const bottom = computedHeight - BASE_LABEL;
  const xOf = (v: number) =>
    left + ((plotRight - left) * clamp(safe(v) - scale.min, 0, scale.max - scale.min || 1)) / (scale.max - scale.min || 1);

  const hasSelected = selectedId !== undefined && selectedId !== null;
  const targetColor = target?.color ?? 'var(--warn-fill)';

  return {
    count: n,
    start: 0,
    height: computedHeight,
    hit: (_px, py) => {
      const idx = Math.floor((py - headerTop) / ROW_H);
      return idx < 0 || idx >= n ? null : idx;
    },
    point: (i) => {
      const it = items[i];
      const anchorVal = isNum(it.p95) ? it.p95 : isNum(it.p50) ? it.p50 : 0;
      return {
        x: xOf(anchorVal),
        y: headerTop + i * ROW_H + ROW_H / 2,
        title: it.label,
        rows: [
          { label: p50Name, value: isNum(it.p50) ? show(it.p50) : 'No data', color: it.color ?? 'var(--viz-1)' },
          { label: p95Name, value: isNum(it.p95) ? show(it.p95) : 'No data', color: 'var(--viz-2)' },
          ...(isNum(it.p99) ? [{ label: p99Name, value: show(it.p99), color: 'var(--viz-3)' }] : []),
          ...(typeof it.count === 'number' ? [{ label: 'Samples', value: count(it.count) }] : []),
        ],
        ...(it.subtitle ? { note: it.subtitle } : onSelect ? { note: 'Select to inspect' } : {}),
      };
    },
    mark: (i) => (
      <rect
        x={0}
        y={headerTop + i * ROW_H + 2}
        width={width}
        height={ROW_H - 4}
        rx={8}
        fill="var(--plot)"
        opacity={0.07}
      />
    ),
    control: onSelect
      ? (i) => ({
          rect: { x: 0, y: headerTop + i * ROW_H + 2, w: width, h: ROW_H - 4 },
          onSelect: () => onSelect(items[i].id),
          pressed: selectedId === items[i].id,
          radius: 8,
        })
      : undefined,
    svg: (
      <>
        {/* Vertical gridlines & bottom X ticks */}
        {xTicks.map((t) => (
          <line
            key={t.text}
            x1={xOf(t.value)}
            x2={xOf(t.value)}
            y1={headerTop}
            y2={bottom}
            className={t.value === 0 ? 'stroke-line-strong' : 'stroke-line'}
          />
        ))}
        {placeLabels(
          xTicks.map((t, i) => ({ key: i, x: xOf(t.value), text: t.text })),
          left,
          plotRight,
        ).map((l) => (
          <text
            key={l.key}
            x={l.x}
            y={computedHeight - 6}
            textAnchor="middle"
            className="fill-muted text-caption"
          >
            {l.text}
          </text>
        ))}

        {/* Right column header */}
        <text x={width - 2} y={headerTop - 6} textAnchor="end" className="fill-muted text-caption font-medium">
          {p95Name}
        </text>

        {/* Optional vertical target line */}
        {target && (
          <g className="viz-fade" style={delay(220)}>
            <line
              x1={xOf(target.value)}
              x2={xOf(target.value)}
              y1={headerTop}
              y2={bottom}
              stroke={targetColor}
              strokeWidth={1.5}
              strokeDasharray="4 4"
            />
            <Note
              x={clamp(xOf(target.value), left + 40, plotRight - 40)}
              y={headerTop - 6}
              anchor="middle"
              color={targetColor}
            >
              {target.label}
            </Note>
          </g>
        )}

        {/* Ranked percentile range bars */}
        {items.map((it, i) => {
          const midY = headerTop + i * ROW_H + ROW_H / 2;
          const barColor = it.color ?? 'var(--viz-1)';
          const v50 = isNum(it.p50) ? it.p50 : null;
          const v95 = isNum(it.p95) ? it.p95 : null;
          const v99 = isNum(it.p99) ? it.p99 : null;
          const x50 = v50 !== null ? xOf(v50) : null;
          const x95 = v95 !== null ? xOf(v95) : null;
          const x99 = v99 !== null ? xOf(v99) : null;
          const rangeStart = x50 ?? left;
          const rangeEnd = x95 ?? rangeStart;
          const isDimmed = hasSelected && selectedId !== it.id;

          return (
            <g
              key={it.id}
              className="viz-cell-transition"
              style={{ opacity: isDimmed ? 0.38 : undefined }}
            >
              {/* Row label */}
              <text
                x={left - 10}
                y={it.subtitle ? midY - 1 : midY + 4}
                textAnchor="end"
                className="fill-ink text-small font-medium"
              >
                {fit(it.label, left - 12, 500, 13)}
              </text>
              {it.subtitle && (
                <text
                  x={left - 10}
                  y={midY + 13}
                  textAnchor="end"
                  className="fill-muted text-caption"
                >
                  {fit(it.subtitle, left - 12, 400, 12)}
                </text>
              )}

              {/* Background track */}
              <rect
                x={left}
                y={midY - 3}
                width={plotRight - left}
                height={6}
                rx={3}
                className="fill-well"
              />

              {/* Animated range geometry */}
              <g className="viz-grow-x" style={{ ...delay(stagger(i, n, 45, 280)), transformOrigin: `${left}px 0` }}>
                {/* Whisker from p50/p95 out to p99 + vertical cap */}
                {x99 !== null && (x50 !== null || x95 !== null) && (
                  <>
                    <line
                      x1={x95 ?? x50 ?? left}
                      x2={x99}
                      y1={midY}
                      y2={midY}
                      stroke={barColor}
                      strokeWidth={2}
                      strokeOpacity={0.55}
                    />
                    <line
                      x1={x99}
                      x2={x99}
                      y1={midY - 6}
                      y2={midY + 6}
                      stroke={barColor}
                      strokeWidth={2}
                      strokeLinecap="round"
                    />
                  </>
                )}

                {/* p50 -> p95 thick percentile bar */}
                {x50 !== null && x95 !== null && (
                  <rect
                    x={Math.min(rangeStart, rangeEnd)}
                    y={midY - 4.5}
                    width={Math.max(4, Math.abs(rangeEnd - rangeStart))}
                    height={9}
                    rx={4.5}
                    fill={barColor}
                    fillOpacity={0.34}
                    stroke={barColor}
                    strokeWidth={1.25}
                  />
                )}

                {/* p95 marker dot */}
                {x95 !== null && <Dot x={x95} y={midY} color="var(--viz-2)" r={3.5} />}

                {/* p50 (Median) primary dot */}
                {x50 !== null && <Dot x={x50} y={midY} color={barColor} r={5} />}
              </g>

              {/* Right tabular readout */}
              <text
                x={width - 2}
                y={midY + 4}
                textAnchor="end"
                className="fill-secondary-ink text-caption font-semibold"
              >
                {readoutTexts[i]}
              </text>
            </g>
          );
        })}
      </>
    ),
  };
}

/**
 * Percentile band visualization in two modes:
 * - `timeseries`: Median solid curve, p95 dashed curve, shaded Median–p99 ribbon, optional stacked breakdown bars.
 * - `horizontal`: Ranked horizontal percentile range bars (Median dot — p95 bar — p99 cap).
 */
export function PercentileBandChart(props: PercentileBandChartProps) {
  const { format, tickFormat, target, labels, header, table, mode, ...frame } = props;
  const show = format ?? defaultLatency;
  const p50Name = labels?.p50 ?? 'Typical';
  const p95Name = labels?.p95 ?? 'Slowest 5%';
  const p99Name = labels?.p99 ?? 'Slowest 1%';

  const empty =
    props.mode === 'timeseries' ? props.points.length === 0 : props.items.length === 0;

  const hasP99 =
    props.mode === 'timeseries'
      ? props.points.some((p) => isNum(p.p99))
      : props.items.some((it) => isNum(it.p99));

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    if (props.mode === 'timeseries') {
      return {
        columns: [
          { label: 'Period', align: 'left' },
          { label: p50Name, align: 'right' },
          { label: p95Name, align: 'right' },
          ...(hasP99 ? [{ label: p99Name, align: 'right' as const }] : []),
        ],
        rows: props.points.map((pt) => [
          pt.label,
          isNum(pt.p50) ? show(pt.p50) : '—',
          isNum(pt.p95) ? show(pt.p95) : '—',
          ...(hasP99 ? [isNum(pt.p99) ? show(pt.p99) : '—'] : []),
        ]),
      };
    }
    return {
      columns: [
        { label: 'Name', align: 'left' },
        { label: p50Name, align: 'right' },
        { label: p95Name, align: 'right' },
        ...(hasP99 ? [{ label: p99Name, align: 'right' as const }] : []),
      ],
      rows: props.items.map((it) => [
        it.label,
        isNum(it.p50) ? show(it.p50) : '—',
        isNum(it.p95) ? show(it.p95) : '—',
        ...(hasP99 ? [isNum(it.p99) ? show(it.p99) : '—'] : []),
      ]),
    };
  }, [empty, props, p50Name, p95Name, p99Name, hasP99, show]);

  const legend = !empty ? (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-mid">
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className={
            mode === 'horizontal'
              ? 'inline-block size-2.5 rounded-full'
              : 'inline-block h-[2.5px] w-3.5 rounded-full'
          }
          style={{ backgroundColor: 'var(--viz-1)' }}
        />
        {p50Name}
      </span>
      <span className="inline-flex items-center gap-1.5">
        {mode === 'horizontal' ? (
          <span
            aria-hidden="true"
            className="inline-block h-2 w-4 rounded-full border"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--viz-1) 34%, transparent)',
              borderColor: 'var(--viz-1)',
            }}
          />
        ) : (
          <span
            aria-hidden="true"
            className="inline-block w-3.5 border-t-2 border-dashed"
            style={{ borderColor: 'var(--viz-2)' }}
          />
        )}
        {p95Name}
      </span>
      {hasP99 && (
        <span className="inline-flex items-center gap-1.5">
          {mode === 'horizontal' ? (
            <span aria-hidden="true" className="inline-flex items-center">
              <span className="inline-block h-[2px] w-3" style={{ backgroundColor: 'var(--viz-1)', opacity: 0.6 }} />
              <span className="inline-block h-2.5 w-[2px]" style={{ backgroundColor: 'var(--viz-1)' }} />
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="inline-block h-2.5 w-3.5 rounded-[3px]"
              style={{ backgroundColor: 'color-mix(in srgb, var(--viz-1) 24%, transparent)' }}
            />
          )}
          {mode === 'horizontal' ? p99Name : `${p50Name}–${p99Name} band`}
        </span>
      )}
    </div>
  ) : null;

  const combinedHeader =
    header || legend ? (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {header}
        {legend}
      </div>
    ) : undefined;

  const defaultHeight =
    props.mode === 'horizontal'
      ? Math.max(160, (target ? 24 : 18) + props.items.length * ROW_H + BASE_LABEL)
      : 276;

  return (
    <VizFrame
      name="PercentileBandChart"
      height={defaultHeight}
      {...frame}
      header={combinedHeader}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        props.mode === 'timeseries'
          ? buildPercentileBandDrawing(width, height, {
              mode: 'timeseries',
              points: props.points,
              format,
              tickFormat,
              target,
              labels,
            })
          : buildPercentileBandDrawing(width, height, {
              mode: 'horizontal',
              items: props.items,
              format,
              tickFormat,
              target,
              labels,
              onSelect: props.onSelect,
              selectedId: props.selectedId,
            })
      }
    />
  );
}
