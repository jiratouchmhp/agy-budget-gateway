import { useId } from 'react';
import { trimRows } from './HoverCard';
import { VizFrame, type VizValueProps } from './VizFrame';
import { BASE_LABEL, Dot, Fade, Note, XLabels, YAxis, delay, gutter, stagger, svgId, yOf } from './parts';
import { clamp, labelTicks, maxOf, minOf, niceScale, safe, smoothPath, type Pt } from './scale';
import { axisFor, money, spacedLabels, textWidth } from './text';

export interface TrendSeries {
  id: string;
  label: string;
  /** One value per entry of `x`. Null leaves a gap, for example an hour without requests. */
  values: ReadonlyArray<number | null>;
  color: string;
  dashed?: boolean;
}

export interface TrendChartProps extends VizValueProps {
  x: readonly string[];
  series: readonly TrendSeries[];
  /** The last entry is today, which is not over yet. */
  todayIsPartial?: boolean;
  target?: { value: number; label: string };
  marker?: { index: number; label: string };
  /** Top of the scale, for example 100 for a percentage. Higher values still fit. */
  max?: number;
}

const TOP = 12;
const RIGHT = 12;

/** Lines over time. */
export function TrendChart({ x, series, todayIsPartial, target, marker, max, format, tickFormat, ...frame }: TrendChartProps) {
  const uid = svgId(useId());
  const show = format ?? money;
  const n = x.length;

  return (
    <VizFrame
      name="TrendChart"
      height={276}
      {...frame}
      empty={n === 0 || series.length === 0}
      draw={(width, height) => {
        const all = series.flatMap((s) => s.values.slice(0, n));
        const axis = axisFor(format, all, tickFormat);
        const high = Math.max(max ?? 0, maxOf(all) * (max ? 1 : 1.04), target?.value ?? 0);
        const scale = niceScale(minOf(all), high, { ...axis.nice, count: height < 140 ? 3 : 4 });
        const ticks = labelTicks(scale, axis.write);
        const left = gutter(ticks);
        const right = width - RIGHT;
        const bottom = height - BASE_LABEL;
        const at = (i: number) => (n === 1 ? (left + right) / 2 : left + ((right - left) * i) / (n - 1));
        const y = yOf(scale, TOP, bottom);
        const filled = series.filter((s) => !s.dashed).length <= 3;
        const partial = Boolean(todayIsPartial) && n > 1;

        const lines = series.map((s, j) => {
          const cut = partial && !s.dashed;
          const runs: Pt[][] = [[]];
          s.values.slice(0, cut ? n - 1 : n).forEach((v, i) => {
            if (v === null || !Number.isFinite(v)) runs.push([]);
            else runs[runs.length - 1].push([at(i), y(v)]);
          });
          const parts = runs.filter((r) => r.length > 0);
          const yesterday = s.values[n - 2];
          const today = s.values[n - 1];
          return (
            <g key={s.id}>
              <g className="viz-reveal" style={delay(stagger(j, series.length, 90, 250))}>
                {!s.dashed && filled && <Fade id={`${uid}-${j}`} color={s.color} />}
                {parts.map((points, k) => {
                  const d = smoothPath(points);
                  if (points.length === 1) return <Dot key={k} x={points[0][0]} y={points[0][1]} color={s.color} r={n === 1 ? 7 : 4.5} />;
                  return (
                    <g key={k}>
                      {!s.dashed && filled && (
                        <path
                          d={`${d}L${points[points.length - 1][0]} ${y(0)}L${points[0][0]} ${y(0)}Z`}
                          fill={`url(#${uid}-${j})`}
                        />
                      )}
                      <path
                        d={d}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={s.dashed || series.length > 8 ? 1.75 : 2.5}
                        strokeDasharray={s.dashed ? '5 5' : undefined}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity={series.length > 8 ? 0.7 : undefined}
                      />
                    </g>
                  );
                })}
              </g>
              {cut && today !== null && (
                <g className="viz-fade">
                  {yesterday !== null && (
                    <line
                      x1={at(n - 2)}
                      y1={y(safe(yesterday))}
                      x2={at(n - 1)}
                      y2={y(safe(today))}
                      stroke={s.color}
                      strokeWidth={2}
                      strokeDasharray="2 5"
                      strokeLinecap="round"
                    />
                  )}
                  <circle cx={at(n - 1)} cy={y(safe(today))} r={4} className="fill-card" stroke={s.color} strokeWidth={2} />
                </g>
              )}
            </g>
          );
        });

        const now = partial ? series.find((s) => !s.dashed) : undefined;
        const nowX = at(n - 1);
        const nowY = now ? y(safe(now.values[n - 1])) : 0;
        const nowPlacement = (() => {
          if (!now) return null;
          const labelW = textWidth('Today (partial)') + 8;
          const clearanceFor = (lx: number, ly: number) => {
            const bandLeft = lx - labelW;
            const bandRight = lx;
            const topEdge = ly - 10;
            const botEdge = ly + 2;
            let best = Infinity;
            for (const s of series) {
              for (let i = Math.max(0, n - 5); i < n; i++) {
                const v1 = s.values[i];
                if (typeof v1 !== 'number' || !Number.isFinite(v1)) continue;
                const x1 = at(i);
                const y1 = y(v1);
                if (x1 >= bandLeft - 4 && x1 <= bandRight + 4) {
                  const d = botEdge < y1 ? y1 - botEdge : topEdge > y1 ? topEdge - y1 : 0;
                  if (d < best) best = d;
                }
                if (i + 1 < n) {
                  const v2 = s.values[i + 1];
                  if (typeof v2 === 'number' && Number.isFinite(v2)) {
                    const x2 = at(i + 1);
                    const y2 = y(v2);
                    const segLo = Math.max(x1, bandLeft);
                    const segHi = Math.min(x2, bandRight);
                    if (segHi >= segLo && x2 > x1) {
                      const ya = y1 + ((y2 - y1) * (segLo - x1)) / (x2 - x1);
                      const yb = y1 + ((y2 - y1) * (segHi - x1)) / (x2 - x1);
                      const minY = Math.min(ya, yb);
                      const maxY = Math.max(ya, yb);
                      const d = botEdge < minY ? minY - botEdge : topEdge > maxY ? topEdge - maxY : 0;
                      if (d < best) best = d;
                    }
                  }
                }
              }
            }
            return best;
          };

          // Prefer anchored positions right next to the partial dot: below, above, or to its left.
          const leftX = nowX - 10;
          const candidates: Array<{ x: number; y: number; leader?: boolean }> = [
            { x: right, y: nowY + 18 },
            { x: right, y: nowY - 10 },
            ...(leftX - labelW >= left ? [{ x: leftX, y: clamp(nowY + 4, TOP + 11, bottom - 4) }] : []),
            { x: right, y: nowY - 26, leader: true },
            { x: right, y: nowY + 30, leader: true },
          ].filter((c) => c.y >= TOP + 11 && c.y <= bottom - 3);

          let chosen = candidates[0] ?? { x: right, y: clamp(nowY - 10, TOP + 11, bottom - 3) };
          let bestScore = -1;
          for (const c of candidates) {
            const gap = clearanceFor(c.x, c.y);
            if (gap >= 8) return c;
            if (gap > bestScore) {
              bestScore = gap;
              chosen = c;
            }
          }
          return chosen;
        })();
        const targetY = target ? y(target.value) : 0;
        const markAt = marker ? clamp(marker.index, 0, n - 1) : 0;
        const markY = marker ? y(safe(series[0].values[markAt])) : 0;
        const markLeft = marker ? at(markAt) - 12 - textWidth(marker.label, 600) >= left : false;

        return {
          count: n,
          start: n - 1,
          hit: (px) => clamp(Math.round(((px - at(0)) / Math.max(1, right - left)) * Math.max(1, n - 1)), 0, n - 1),
          point: (i) => ({
            x: at(i),
            y: Math.min(...series.map((s) => y(safe(s.values[i])))),
            title: x[i],
            ...trimRows(
              series
                .filter((s) => s.values[i] !== undefined)
                .map((s) => {
                  const v = s.values[i];
                  return { label: s.label, value: v === null ? 'No data' : show(safe(v)), color: s.color, sort: v ?? -Infinity };
                }),
            ),
          }),
          mark: (i) => (
            <>
              <line x1={at(i)} x2={at(i)} y1={TOP} y2={bottom} className="stroke-line-strong" />
              {series.map((s) =>
                typeof s.values[i] === 'number' ? <Dot key={s.id} x={at(i)} y={y(s.values[i])} color={s.color} /> : null,
              )}
            </>
          ),
          svg: (
            <>
              <YAxis ticks={ticks} y={y} left={left} right={right} />
              <XLabels labels={spacedLabels(x, at, left, right)} y={height - 6} />
              {lines}
              {now && nowPlacement && (
                <g className="viz-fade">
                  {nowPlacement.leader && Math.abs(nowPlacement.y - nowY) > 16 && (
                    <line
                      x1={nowX}
                      x2={nowX}
                      y1={nowPlacement.y < nowY ? nowPlacement.y + 3 : nowPlacement.y - 11}
                      y2={nowPlacement.y < nowY ? nowY - 6 : nowY + 6}
                      className="stroke-line-strong"
                      strokeWidth={1}
                      strokeDasharray="2 2"
                    />
                  )}
                  <text
                    x={nowPlacement.x}
                    y={nowPlacement.y}
                    textAnchor="end"
                    className="viz-halo fill-muted text-caption"
                  >
                    Today (partial)
                  </text>
                </g>
              )}
              {target && (
                <g className="viz-fade">
                  <line x1={left} x2={right} y1={targetY} y2={targetY} stroke="var(--good)" strokeWidth={1.5} strokeDasharray="3 4" />
                  <Note x={right} y={targetY - 6 < 11 ? targetY + 15 : targetY - 6} anchor="end" color="var(--good)">
                    {target.label}
                  </Note>
                </g>
              )}
              {marker && (
                <g className="viz-fade">
                  <circle cx={at(markAt)} cy={markY} r={5} className="fill-card" stroke={series[0].color} strokeWidth={2.5} />
                  <Note x={at(markAt) + (markLeft ? -10 : 10)} y={Math.max(11, markY - 10)} anchor={markLeft ? 'end' : 'start'}>
                    {marker.label}
                  </Note>
                </g>
              )}
            </>
          ),
        };
      }}
    />
  );
}
