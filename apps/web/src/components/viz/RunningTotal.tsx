import { useId } from 'react';
import { VizFrame, type VizValueProps } from './VizFrame';
import { BASE_LABEL, Dot, Fade, Note, XLabels, YAxis, delay, gutter, svgId, yOf } from './parts';
import { clamp, labelTicks, niceScale, overlaps, safe, smoothPath, type Pt, type Rect } from './scale';
import { axisFor, money, placeLabels, shortMoney, textWidth } from './text';

export interface RunningTotalProps extends VizValueProps {
  /**
   * The days so far, as YYYY-MM-DD or as labels such as "Dec 1". When the month does not start on the 1st, use
   * YYYY-MM-DD or give all `totalDays` labels, because later labels are worked out from the last one.
   */
  days: readonly string[];
  /** Spend on each day so far. */
  dayTotals: readonly number[];
  totalDays: number;
  /** Null when there is no cap. */
  capUsd: number | null;
  /** Null for a finished month, or when there is not enough history to say. */
  projectedEndUsd: number | null;
  lowUsd?: number | null;
  highUsd?: number | null;
  /** Share of the cap where requests move to a cheaper model. Null when that rule is off. */
  cheaperPct?: number | null;
  /** Share of the cap where requests stop. */
  stopPct?: number;
  /** Limits are only watched, so nothing stops at the cap. */
  watchOnly?: boolean;
  /** Optional locale for inline chart annotations (defaults to 'en'). */
  locale?: 'en' | 'th';
}

const TOP = 20;
const DAY_MS = 86_400_000;

/** "Dec 23" for any day of the month, also for days that are still to come. */
function dayLabel(days: readonly string[], i: number): string {
  const known = Math.min(i, days.length - 1);
  const text = days[known] ?? '';
  const ahead = i - known;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const date = new Date(Date.parse(`${text.slice(0, 10)}T00:00:00Z`) + ahead * DAY_MS);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  return ahead === 0 ? text : text.replace(/\d+/, (d) => String(Number(d) + ahead));
}

/** Spend added up day by day, with the cap and the likely finish. */
export function RunningTotal({
  days,
  dayTotals,
  totalDays,
  capUsd,
  projectedEndUsd,
  lowUsd,
  highUsd,
  cheaperPct = 90,
  stopPct = 100,
  watchOnly = false,
  locale = 'en',
  format,
  tickFormat,
  ...frame
}: RunningTotalProps) {
  const uid = svgId(useId());
  const show = format ?? money;
  const short = format ?? shortMoney;

  return (
    <VizFrame
      name="RunningTotal"
      height={286}
      {...frame}
      empty={totalDays < 1}
      draw={(width, height) => {
        const n = Math.min(dayTotals.length, totalDays);
        const N = totalDays;
        let sum = 0;
        const sums = dayTotals.slice(0, n).map((v) => (sum += safe(v)));
        const last = sum;
        const end = projectedEndUsd !== null && n > 0 && n < N ? Math.max(last, safe(projectedEndUsd)) : null;
        const low = end === null ? 0 : clamp(lowUsd ?? end, last, end);
        const high = end === null ? 0 : Math.max(end, highUsd ?? end);

        const cap = capUsd !== null && capUsd > 0 ? capUsd : null;
        const drawCap = cap !== null && last >= cap * 0.25;
        const stop = cap === null ? 0 : (cap * stopPct) / 100;
        const cheaper = cap === null || watchOnly || cheaperPct === null || cheaperPct >= stopPct ? null : (cap * cheaperPct) / 100;

        const axis = axisFor(format, dayTotals, tickFormat);
        const peak = Math.max(last, high, drawCap ? stop : 0) * 1.06;
        const scale = niceScale(0, peak, { ...axis.nice, count: height < 140 ? 3 : 4 });
        const ticks = labelTicks(scale, axis.write);
        const endText = end === null ? '' : short(end);
        const left = gutter(ticks);
        const right = width - (end === null ? 12 : Math.ceil(textWidth(endText, 600)) + 12);
        const bottom = height - BASE_LABEL;
        const at = (day: number) => (N === 1 ? (left + right) / 2 : left + ((right - left) * (day - 1)) / (N - 1));
        const y = yOf(scale, TOP, bottom);
        const points: Pt[] = sums.map((v, i) => [at(i + 1), y(v)]);
        const line = smoothPath(points);
        const slope = end === null ? 0 : (end - last) / (N - n);
        const dayAt = (v: number) => n + (v - last) / slope;

        const room = right - left - 16;
        const pick = (...texts: string[]) => texts.find((t) => textWidth(t, 600) <= room) ?? texts[texts.length - 1];
        // The drawn lines, so that no words end up on top of them.
        const lineAt = (px: number): number | null => {
          const d = 1 + ((px - left) / Math.max(1, right - left)) * (N - 1);
          if (n === 0 || d < 1 || d > N) return null;
          if (d >= n) return end === null ? null : y(last + slope * (d - n));
          const i = Math.floor(d) - 1;
          return y(sums[i] + (sums[Math.min(n - 1, i + 1)] - sums[i]) * (d - 1 - i));
        };
        const crossesLine = (box: Rect) => {
          for (let px = box.x - 4; px <= box.x + box.w + 4; px += 4) {
            const ly = lineAt(px);
            if (ly !== null && ly > box.y - 3 && ly < box.y + box.h + 3) return true;
          }
          return false;
        };
        const taken: Rect[] = [];
        /** Long text on the left, then on the right, then the same for the short text. */
        const beside = (texts: string[], weight: number, ty: number) => {
          const options = texts.flatMap((text) => {
            const w = textWidth(text, weight);
            return [left + 8, right - 8 - w].map((x) => ({ text, x, box: { x, y: ty - 12, w, h: 15 } }));
          });
          const best = options.find((o) => o.box.x >= left && !crossesLine(o.box) && !taken.some((t) => overlaps(t, o.box, 2)));
          const chosen = best ?? options[options.length - 2];
          taken.push(chosen.box);
          return chosen;
        };
        const isTh = locale === 'th';
        const stopNote = drawCap
          ? beside(
              isTh
                ? watchOnly
                  ? [`วงเงิน ${show(stop)} (เฝ้าระวังเท่านั้น)`, `วงเงิน ${show(stop)}`]
                  : stopPct === 100
                  ? [`วงเงิน ${show(stop)} (หยุดคำขอ)`, `วงเงิน ${show(stop)}`]
                  : [`หยุดคำขอที่ ${show(stop)} (${stopPct}%)`, `หยุดที่ ${show(stop)}`]
                : watchOnly
                ? [`Limit ${show(stop)} (monitor only)`, `Limit ${show(stop)}`]
                : stopPct === 100
                ? [`Limit ${show(stop)} (hard stop)`, `Limit ${show(stop)}`]
                : [`Hard stop at ${show(stop)} (${stopPct}%)`, `Stop ${show(stop)}`],
              600,
              y(stop) - 6,
            )
          : null;
        const cheaperNote =
          drawCap && cheaper !== null
            ? beside(
                isTh
                  ? [`เกณฑ์สลับโมเดลสำรอง ${cheaperPct}%`, `โมเดลสำรอง ${cheaperPct}%`]
                  : [`${cheaperPct}% downgrade threshold`, `${cheaperPct}% downgrade`],
                400,
                y(cheaper) + 15,
              )
            : null;
        const capPct = cap === null ? 0 : (100 * last) / cap;
        const capText =
          cap === null || drawCap
            ? ''
            : pick(
                isTh
                  ? `วงเงิน ${show(cap)} (ใช้แล้ว ${last > 0 ? (capPct < 1 ? '<1' : Math.round(capPct)) : 0}%)`
                  : `Limit ${show(cap)} (${last > 0 ? (capPct < 1 ? '<1' : Math.round(capPct)) : 0}% used)`,
                isTh ? `วงเงิน ${show(cap)}` : `Limit ${show(cap)}`,
              );

        // The label for today goes above and to the left of its dot, or wherever else there is room.
        const nowText = isTh
          ? n === N || end === null
            ? n === N
              ? `รวม ${show(last)}`
              : `ใช้ไปแล้ว ${show(last)}`
            : `วันนี้ ${show(last)}`
          : n === N || end === null
            ? n === N
              ? `Total ${show(last)}`
              : `So far ${show(last)}`
            : `Today ${show(last)}`;
        const nowX = n > 0 ? at(n) : 0;
        const nowY = y(last);
        const nowWidth = textWidth(nowText, 600);
        if (drawCap) taken.push({ x: left, y: y(stop) - 1, w: right - left, h: 2 });
        if (capText) taken.push({ x: left + 8, y: TOP - 14, w: textWidth(capText), h: 18 });
        const spots = [
          { x: nowX - 12 - nowWidth, y: nowY - 8 },
          { x: nowX - 12 - nowWidth, y: nowY - 26 },
          { x: nowX + 14, y: nowY + 18 },
          { x: nowX - 6, y: nowY - 16 },
          { x: nowX - 12 - nowWidth, y: nowY + 22 },
          { x: nowX - 12 - nowWidth, y: nowY + 34 },
          { x: clamp(nowX - nowWidth / 2, left + 4, Math.max(left + 4, right - nowWidth)), y: nowY - 34 },
          ...[44, 52, 62, 76].map((up) => ({ x: clamp(nowX - 12 - nowWidth, left + 4, Math.max(left + 4, right - nowWidth)), y: nowY - up })),
        ];
        const fits = (s: { x: number; y: number }) =>
          s.x >= left + 2 &&
          s.x + nowWidth <= width &&
          s.y > 10 &&
          s.y < bottom - 4 &&
          !taken.some((t) => overlaps(t, { x: s.x, y: s.y - 12, w: nowWidth, h: 15 }));
        const clearOfLine = (s: { x: number; y: number }) => !crossesLine({ x: s.x + 4, y: s.y - 9, w: nowWidth - 8, h: 9 });
        const spot = spots.find((s) => fits(s) && clearOfLine(s)) ?? spots.find(fits) ?? spots[spots.length - 1];

        const wanted = [1, N, ...(n > 0 ? [n] : []), 8, 15, 22].filter((d, i, a) => d <= N && a.indexOf(d) === i);
        const crossings =
          end !== null && drawCap && slope > 0
            ? [
                { v: cheaper, color: 'var(--warn-fill)' },
                { v: stop, color: 'var(--bad-fill)' },
              ].filter((c): c is { v: number; color: string } => c.v !== null && c.v > last && c.v <= end)
            : [];

        const valueOn = (i: number) => (i < n ? sums[i] : end === null ? null : last + slope * (i + 1 - n));
        const readableDays = end === null ? n : N;

        return {
          count: readableDays,
          start: Math.max(0, n - 1),
          hit: (px) => clamp(Math.round(((px - left) / Math.max(1, right - left)) * Math.max(1, N - 1)), 0, readableDays - 1),
          point: (i) => {
            const v = valueOn(i) ?? 0;
            const share = cap === null ? null : (100 * v) / cap;
            return {
              x: at(i + 1),
              y: y(v),
              title: dayLabel(days, i),
              rows: [
                { label: i < n ? 'Cumulative spend' : 'Projected cumulative', value: show(v) },
                ...(i < n ? [{ label: 'Daily spend', value: show(safe(dayTotals[i])) }] : []),
                ...(share !== null ? [{ label: 'Limit used', value: share > 0 && share < 1 ? '<1%' : `${Math.round(share)}%` }] : []),
                ...(i === N - 1 && end !== null && high > low ? [{ label: 'Range', value: `${short(low)} to ${short(high)}` }] : []),
              ],
            };
          },
          mark: (i) => (
            <>
              <line x1={at(i + 1)} x2={at(i + 1)} y1={TOP} y2={bottom} className="stroke-line-strong" />
              <Dot x={at(i + 1)} y={y(valueOn(i) ?? 0)} color="var(--viz-1)" />
            </>
          ),
          svg: (
            <>
              <YAxis ticks={ticks} y={y} left={left} right={right} />
              <XLabels
                labels={placeLabels(wanted.map((d) => ({ key: d, x: at(d), text: dayLabel(days, d - 1) })), left, right)}
                y={height - 6}
              />
              {drawCap && (
                <g className="viz-fade" style={delay(100)}>
                  <rect x={left} y={TOP} width={right - left} height={Math.max(0, y(stop) - TOP)} fill="var(--bad-fill)" opacity={0.06} />
                  {cheaper !== null && (
                    <rect x={left} y={y(stop)} width={right - left} height={y(cheaper) - y(stop)} fill="var(--warn-fill)" opacity={0.1} />
                  )}
                  <line x1={left} x2={right} y1={y(stop)} y2={y(stop)} stroke="var(--bad-fill)" strokeWidth={1.5} />
                </g>
              )}
              {n > 0 && (
                <g className="viz-reveal">
                  <Fade id={uid} color="var(--viz-1)" from={0.28} to={0.02} />
                  {n > 1 && <path d={`${line}L${nowX} ${y(0)}L${left} ${y(0)}Z`} fill={`url(#${uid})`} />}
                  {n > 1 && (
                    <path d={line} fill="none" stroke="var(--viz-1)" strokeWidth={2.75} strokeLinecap="round" strokeLinejoin="round" />
                  )}
                </g>
              )}
              {end !== null && (
                <g className="viz-fade">
                  <path d={`M${nowX} ${nowY}L${at(N)} ${y(high)}L${at(N)} ${y(low)}Z`} fill="var(--viz-1)" opacity={0.16} />
                  <line
                    x1={nowX}
                    y1={nowY}
                    x2={at(N)}
                    y2={y(end)}
                    stroke="var(--viz-1)"
                    strokeWidth={2.25}
                    strokeDasharray="2 6"
                    strokeLinecap="round"
                  />
                  <Note x={at(N) + 8} y={y(end) + 4} anchor="start">
                    {endText}
                  </Note>
                  {crossings.map((c) => (
                    <Dot key={c.color} x={at(dayAt(c.v))} y={y(c.v)} color={c.color} r={5} />
                  ))}
                </g>
              )}
              {stopNote && (
                <g className="viz-fade" style={delay(100)}>
                  <Note x={stopNote.x} y={y(stop) - 6} anchor="start" color="var(--bad)">
                    {stopNote.text}
                  </Note>
                  {cheaperNote && (
                    <text x={cheaperNote.x} y={cheaperNote.box.y + 12} className="viz-halo text-caption" style={{ fill: 'var(--warn)' }}>
                      {cheaperNote.text}
                    </text>
                  )}
                </g>
              )}
              {capText && (
                <text x={left + 8} y={TOP - 1} className="viz-halo viz-fade fill-mid text-caption">
                  {capText}
                </text>
              )}
              {n > 0 && (
                <g className="viz-fade">
                  <circle cx={nowX} cy={nowY} r={9} fill="var(--viz-1)" opacity={0.16} />
                  <Dot x={nowX} y={nowY} color="var(--viz-1)" r={5} />
                  <Note x={spot.x} y={spot.y} anchor="start">
                    {nowText}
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
