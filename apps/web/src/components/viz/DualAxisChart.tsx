import { useId, useMemo } from 'react';
import type { VizTable } from './NumbersTable';
import { VizFrame, type VizBaseProps, type VizDrawing } from './VizFrame';
import { BASE_LABEL, Dot, Fade, Note, XLabels, YAxis, delay, gutter, stagger, svgId, yOf } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, smoothPath, type Pt } from './scale';
import { axisFor, fit, money, percent, spacedLabels, type Format } from './text';

export interface DualAxisSeries {
  id?: string;
  label: string;
  values: ReadonlyArray<number | null>;
  color?: string;
  format?: Format;
  tickFormat?: Format;
  /** Optional explicit floor/ceiling for the axis scale. */
  min?: number;
  max?: number;
  /** Left series rendering style: `columns` (default) or `area`. */
  kind?: 'columns' | 'area';
}

export interface DualAxisTarget {
  value: number;
  label: string;
  /** Which axis the target line belongs to (default `'right'`). */
  axis?: 'left' | 'right';
  color?: string;
}

export interface DualAxisChartProps extends VizBaseProps {
  x: readonly string[];
  left: DualAxisSeries;
  right: DualAxisSeries;
  /** Optional horizontal target / SLO line. */
  target?: DualAxisTarget;
  /** Longer hover titles, one per x entry. */
  titles?: readonly string[];
}

const TOP = 24;

/** Pure geometry builder for DualAxisChart (exported for unit tests). */
export function buildDualAxisDrawing(
  width: number,
  height: number,
  {
    uid,
    x,
    left,
    right,
    target,
    titles,
  }: {
    uid: string;
    x: readonly string[];
    left: DualAxisSeries;
    right: DualAxisSeries;
    target?: DualAxisTarget;
    titles?: readonly string[];
  },
): VizDrawing {
  const n = x.length;
  const leftColor = left.color ?? 'var(--viz-1)';
  const rightColor = right.color ?? 'var(--viz-2)';
  const leftShow = left.format ?? money;
  const rightShow = right.format ?? percent;
  const leftKind = left.kind ?? 'columns';

  const leftVals = left.values.slice(0, n);
  const rightVals = right.values.slice(0, n);
  const tickCount = height < 150 ? 3 : 4;

  const leftAxis = axisFor(left.format, leftVals, left.tickFormat);
  const leftPeak = Math.max(
    left.max ?? 0,
    maxOf(leftVals) * (left.max !== undefined ? 1 : 1.06),
    target?.axis === 'left' ? target.value : 0,
  );
  const leftFloor = left.min !== undefined ? Math.min(left.min, minOf(leftVals)) : minOf(leftVals);
  const leftScale = niceScale(leftFloor, leftPeak, {
    ...leftAxis.nice,
    count: tickCount,
    tight: left.min !== undefined && left.min > 0,
  });
  const leftTicks = labelTicks(leftScale, leftAxis.write);

  const rightAxis = axisFor(right.format ?? percent, rightVals, right.tickFormat);
  const rightFinite = rightVals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const rightRawMax = rightFinite.length > 0 ? Math.max(...rightFinite) : 100;
  const rightRawMin = rightFinite.length > 0 ? Math.min(...rightFinite) : 0;
  const rightTargetVal = target && (target.axis ?? 'right') === 'right' ? target.value : undefined;
  const rightPeak = Math.max(
    right.max ?? 0,
    rightRawMax * (right.max !== undefined ? 1 : 1.06),
    rightTargetVal ?? 0,
  );
  const rightFloor =
    right.min !== undefined
      ? Math.min(right.min, rightRawMin, rightTargetVal ?? Infinity)
      : Math.min(0, rightRawMin);
  const rightScale = niceScale(rightFloor, rightPeak, {
    ...rightAxis.nice,
    count: tickCount,
    tight: right.min !== undefined && right.min > 0,
  });
  const rightTicks = labelTicks(rightScale, rightAxis.write);

  const plotLeft = gutter(leftTicks);
  const rightGutter = gutter(rightTicks);
  const plotRight = Math.max(plotLeft + 40, width - rightGutter);
  const bottom = height - BASE_LABEL;

  const slot = (plotRight - plotLeft) / Math.max(1, n);
  const at = (i: number) =>
    leftKind === 'columns'
      ? plotLeft + slot * (i + 0.5)
      : n === 1
        ? (plotLeft + plotRight) / 2
        : plotLeft + ((plotRight - plotLeft) * i) / (n - 1);

  const yLeft = yOf(leftScale, TOP, bottom);
  const yRight = yOf(rightScale, TOP, bottom);
  const leftBase = yLeft(0);
  const colW = Math.min(34, Math.max(2, slot * (n > 90 ? 0.8 : 0.6)));

  // Build contiguous runs for right-axis line (respecting null gaps)
  const rightRuns: Array<{ pts: Pt[]; idxs: number[] }> = [{ pts: [], idxs: [] }];
  rightVals.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (rightRuns[rightRuns.length - 1].pts.length > 0) rightRuns.push({ pts: [], idxs: [] });
    } else {
      rightRuns[rightRuns.length - 1].pts.push([at(i), yRight(v)]);
      rightRuns[rightRuns.length - 1].idxs.push(i);
    }
  });
  const activeRightRuns = rightRuns.filter((r) => r.pts.length > 0);

  // Build left-axis area runs if leftKind === 'area'
  const leftRuns: Pt[][] = [[]];
  if (leftKind === 'area') {
    leftVals.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) leftRuns.push([]);
      else leftRuns[leftRuns.length - 1].push([at(i), yLeft(v)]);
    });
  }
  const activeLeftRuns = leftRuns.filter((r) => r.length > 0);

  const targetAxis = target?.axis ?? 'right';
  const targetColor = target?.color ?? 'var(--good)';
  const targetY = target ? (targetAxis === 'left' ? yLeft(target.value) : yRight(target.value)) : 0;

  return {
    count: n,
    start: n - 1,
    hit: (px) =>
      leftKind === 'columns'
        ? clamp(Math.floor((px - plotLeft) / Math.max(1, slot)), 0, n - 1)
        : n === 1
          ? 0
          : clamp(Math.round(((px - plotLeft) / Math.max(1, plotRight - plotLeft)) * (n - 1)), 0, n - 1),
    point: (i) => {
      const lv = leftVals[i];
      const rv = rightVals[i];
      const hasL = typeof lv === 'number' && Number.isFinite(lv);
      const hasR = typeof rv === 'number' && Number.isFinite(rv);
      const topY = Math.min(hasL ? yLeft(lv) : bottom, hasR ? yRight(rv) : bottom);
      return {
        x: at(i),
        y: topY,
        title: titles?.[i] ?? x[i],
        rows: [
          { label: left.label, value: hasL ? leftShow(lv) : 'No data', color: leftColor },
          { label: right.label, value: hasR ? rightShow(rv) : 'No data', color: rightColor },
        ],
        ...(target ? { note: target.label } : {}),
      };
    },
    mark: (i) => {
      const lv = leftVals[i];
      const rv = rightVals[i];
      const hasL = typeof lv === 'number' && Number.isFinite(lv);
      const hasR = typeof rv === 'number' && Number.isFinite(rv);
      return (
        <>
          {leftKind === 'columns' ? (
            <rect
              x={at(i) - slot / 2}
              y={TOP}
              width={slot}
              height={bottom - TOP}
              rx={Math.min(6, slot / 2)}
              fill="var(--plot)"
              opacity={0.07}
            />
          ) : (
            <line x1={at(i)} x2={at(i)} y1={TOP} y2={bottom} className="stroke-line-strong" />
          )}
          {hasL && <Dot x={at(i)} y={yLeft(lv)} color={leftColor} r={4} />}
          {hasR && <Dot x={at(i)} y={yRight(rv)} color={rightColor} r={4.5} />}
        </>
      );
    },
    svg: (
      <>
        <YAxis ticks={leftTicks} y={yLeft} left={plotLeft} right={plotRight} />
        {/* Right Y-axis ticks & labels */}
        <g>
          <line x1={plotRight} x2={plotRight} y1={TOP} y2={bottom} className="stroke-line" />
          {rightTicks.map((t) => (
            <g key={t.text}>
              <line x1={plotRight} x2={plotRight + 4} y1={yRight(t.value)} y2={yRight(t.value)} className="stroke-line-strong" />
              <text x={plotRight + 8} y={yRight(t.value) + 4} textAnchor="start" className="fill-muted text-caption">
                {t.text}
              </text>
            </g>
          ))}
        </g>

        {/* Axis captions */}
        <text x={plotLeft} y={11} textAnchor="start" className="fill-muted text-caption font-medium">
          {fit(left.label, (plotRight - plotLeft) * 0.48, 500)}
        </text>
        <text x={plotRight} y={11} textAnchor="end" className="fill-muted text-caption font-medium">
          {fit(right.label, (plotRight - plotLeft) * 0.48, 500)}
        </text>

        <XLabels labels={spacedLabels(x, at, plotLeft, plotRight)} y={height - 6} />

        {/* Left series: columns or shaded area */}
        {leftKind === 'columns' ? (
          x.map((_, i) => {
            const v = leftVals[i];
            if (typeof v !== 'number' || !Number.isFinite(v) || v === 0) return null;
            const y0 = leftBase;
            const y1 = yLeft(v);
            const h = Math.max(3, Math.abs(y1 - y0));
            return (
              <g
                key={i}
                className="viz-grow-y"
                style={{
                  ...delay(stagger(i, n, 14, 280)),
                  transformOrigin: `0 ${leftBase}px`,
                }}
              >
                <rect
                  x={at(i) - colW / 2}
                  y={v > 0 ? y0 - h : y0}
                  width={colW}
                  height={h}
                  rx={Math.min(4, colW / 2, h / 2)}
                  fill={leftColor}
                  fillOpacity={0.78}
                />
              </g>
            );
          })
        ) : (
          <g className="viz-reveal">
            <Fade id={`${uid}-left-area`} color={leftColor} from={0.26} to={0.02} />
            {activeLeftRuns.map((pts, k) => {
              const d = smoothPath(pts);
              if (pts.length === 1) {
                return <Dot key={k} x={pts[0][0]} y={pts[0][1]} color={leftColor} r={5} />;
              }
              return (
                <g key={k}>
                  <path
                    d={`${d}L${pts[pts.length - 1][0]} ${leftBase}L${pts[0][0]} ${leftBase}Z`}
                    fill={`url(#${uid}-left-area)`}
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke={leftColor}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* Optional target reference line */}
        {target && (
          <g className="viz-fade" style={delay(220)}>
            <line
              x1={plotLeft}
              x2={plotRight}
              y1={targetY}
              y2={targetY}
              stroke={targetColor}
              strokeWidth={1.5}
              strokeDasharray="4 4"
            />
            <Note
              x={plotRight - 4}
              y={targetY - 6 < TOP + 10 ? targetY + 14 : targetY - 6}
              anchor="end"
              color={targetColor}
            >
              {target.label}
            </Note>
          </g>
        )}

        {/* Right series: smooth line with endpoint dots */}
        <g className="viz-reveal" style={delay(120)}>
          {activeRightRuns.map((run, k) => {
            const d = smoothPath(run.pts);
            const showAllDots = n <= 10;
            const dotPts = showAllDots
              ? run.pts
              : run.pts.length === 1
                ? run.pts
                : [run.pts[0], run.pts[run.pts.length - 1]];
            return (
              <g key={k}>
                {run.pts.length > 1 && (
                  <path
                    d={d}
                    fill="none"
                    stroke={rightColor}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
                {dotPts.map(([px, py], m) => (
                  <Dot key={m} x={px} y={py} color={rightColor} r={run.pts.length === 1 ? 5 : 4} />
                ))}
              </g>
            );
          })}
        </g>
      </>
    ),
  };
}

/** Dual Y-axis chart pairing left-axis columns or area with a right-axis trend line and optional target. */
export function DualAxisChart({
  x,
  left,
  right,
  target,
  titles,
  header,
  table,
  ...frame
}: DualAxisChartProps) {
  const uid = svgId(useId());
  const leftColor = left.color ?? 'var(--viz-1)';
  const rightColor = right.color ?? 'var(--viz-2)';
  const leftShow = left.format ?? money;
  const rightShow = right.format ?? percent;
  const empty = x.length === 0;

  const fallbackTable = useMemo<VizTable | undefined>(() => {
    if (empty) return undefined;
    return {
      columns: [
        { label: 'Period', align: 'left' },
        { label: left.label, align: 'right' },
        { label: right.label, align: 'right' },
      ],
      rows: x.map((label, i) => {
        const lv = left.values[i];
        const rv = right.values[i];
        return [
          titles?.[i] ?? label,
          typeof lv === 'number' && Number.isFinite(lv) ? leftShow(lv) : '—',
          typeof rv === 'number' && Number.isFinite(rv) ? rightShow(rv) : '—',
        ];
      }),
    };
  }, [empty, x, titles, left, right, leftShow, rightShow]);

  const legend = !empty ? (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-mid">
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block size-2.5 rounded-[3px]"
          style={{ backgroundColor: leftColor, opacity: (left.kind ?? 'columns') === 'columns' ? 0.85 : 1 }}
        />
        {left.label}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="inline-flex items-center">
          <span className="inline-block h-[2.5px] w-3.5 rounded-full" style={{ backgroundColor: rightColor }} />
          <span className="-ml-2 inline-block size-2 rounded-full border border-card" style={{ backgroundColor: rightColor }} />
        </span>
        {right.label}
      </span>
      {target && (
        <span className="inline-flex items-center gap-1.5 text-muted">
          <span
            aria-hidden="true"
            className="inline-block w-3.5 border-t-[1.5px] border-dashed"
            style={{ borderColor: target.color ?? 'var(--good)' }}
          />
          {target.label}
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

  return (
    <VizFrame
      name="DualAxisChart"
      height={276}
      {...frame}
      header={combinedHeader}
      table={table ?? fallbackTable}
      empty={empty}
      draw={(width, height) =>
        buildDualAxisDrawing(width, height, {
          uid,
          x,
          left,
          right,
          target,
          titles,
        })
      }
    />
  );
}
