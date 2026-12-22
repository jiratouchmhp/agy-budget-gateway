import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  addDaysToDateKey,
  formatDisplayCurrency,
  getBillingMonthBounds,
  type DisplayCurrency,
} from '@agy/shared';

export interface MonthPaceChartProps {
  billingMonth: string;
  billingCycleStartDay: number;
  isPastMonth: boolean;
  dailySeries: ReadonlyArray<{ date: string; totalUsd: number }>;
  spentUsd: number;
  capUsd: number | null;
  monthlyUncapped: boolean;
  projectedEndUsd: number | null;
  likelyLowUsd: number | null;
  likelyHighUsd: number | null;
  showForecast: boolean;
  currency: DisplayCurrency;
  exchangeRateToUsd: number;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function formatAxisDate(dateKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const mon = SHORT_MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${mon} ${Number(m[3])}`;
}

function roundForecastForLabel(usd: number, rate: number): number {
  const display = Math.max(0, usd) * rate;
  if (display < 10) return usd;
  let step: number;
  if (display >= 100_000) step = 5_000;
  else if (display >= 10_000) step = 500;
  else if (display >= 1_000) step = 100;
  else if (display >= 100) step = 10;
  else step = 1;
  return rate > 0 ? (Math.round(display / step) * step) / rate : usd;
}

/**
 * Running cumulative spend chart for the billing month against its cap, with a dashed forecast
 * line and soft likely range band out to month end.
 *
 * Drawn at exact container width via ResizeObserver (1:1 CSS pixels, no viewBox scaling) so all
 * SVG labels stay at 12px on screen across every viewport.
 */
export function MonthPaceChart({
  billingMonth,
  billingCycleStartDay,
  isPastMonth,
  dailySeries,
  spentUsd,
  capUsd,
  monthlyUncapped,
  projectedEndUsd,
  likelyLowUsd,
  likelyHighUsd,
  showForecast,
  currency,
  exchangeRateToUsd,
}: MonthPaceChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.floor(el.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fmtActual = (usd: number) =>
    formatDisplayCurrency(usd, { currency, exchangeRateToUsd, summary: true });

  const fmtForecastCompact = (usd: number) => {
    const rounded = roundForecastForLabel(usd, exchangeRateToUsd);
    return formatDisplayCurrency(rounded, {
      currency,
      exchangeRateToUsd,
      compact: true,
      summary: true,
    });
  };

  const bounds = useMemo(
    () => getBillingMonthBounds(billingMonth, billingCycleStartDay),
    [billingMonth, billingCycleStartDay],
  );

  // Full list of date keys in the billing month, from day 1 to the final day.
  const allMonthDates = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; i < bounds.days; i += 1) {
      out.push(addDaysToDateKey(bounds.startDate, i));
    }
    return out;
  }, [bounds]);

  // Build cumulative actual points up through the last day in dailySeries.
  const actualPoints = useMemo(() => {
    const byDate = new Map<string, number>();
    let lastDate = bounds.startDate;
    for (const pt of dailySeries) {
      byDate.set(pt.date, (byDate.get(pt.date) ?? 0) + pt.totalUsd);
      if (pt.date > lastDate) lastDate = pt.date;
    }
    if (isPastMonth && allMonthDates.length > 0) {
      lastDate = allMonthDates[allMonthDates.length - 1];
    }
    const pts: Array<{ index: number; date: string; dailyUsd: number; cumulativeUsd: number }> = [];
    let running = 0;
    for (let i = 0; i < allMonthDates.length; i += 1) {
      const date = allMonthDates[i];
      if (date > lastDate && pts.length > 0) break;
      const daySpend = byDate.get(date) ?? 0;
      running += daySpend;
      pts.push({ index: i, date, dailyUsd: daySpend, cumulativeUsd: running });
    }
    // Keep the final cumulative point aligned with the settled month total.
    if (pts.length > 0 && Math.abs(pts[pts.length - 1].cumulativeUsd - spentUsd) > 0.005) {
      pts[pts.length - 1] = { ...pts[pts.length - 1], cumulativeUsd: spentUsd };
    }
    return pts;
  }, [allMonthDates, bounds.startDate, dailySeries, isPastMonth, spentUsd]);

  const lastActual = actualPoints[actualPoints.length - 1] ?? {
    index: 0,
    date: bounds.startDate,
    dailyUsd: 0,
    cumulativeUsd: spentUsd,
  };
  const totalDays = Math.max(1, allMonthDates.length);
  const lastDayIndex = totalDays - 1;
  const hasForecastTail =
    !isPastMonth &&
    showForecast &&
    projectedEndUsd !== null &&
    lastActual.index < lastDayIndex;

  const effectiveCap = !monthlyUncapped && capUsd !== null && capUsd > 0 ? capUsd : null;
  const forecastMid = hasForecastTail ? Math.max(lastActual.cumulativeUsd, projectedEndUsd!) : null;
  const forecastLow = hasForecastTail
    ? Math.max(lastActual.cumulativeUsd, likelyLowUsd ?? forecastMid!)
    : null;
  const forecastHigh = hasForecastTail
    ? Math.max(forecastMid!, likelyHighUsd ?? forecastMid!)
    : null;

  const isNarrow = width < 440;
  const chartHeight = isNarrow ? 204 : 226;
  const padTop = 30;
  const padBottom = 30;
  const padLeft = 8;
  const padRight = hasForecastTail ? (isNarrow ? 58 : 66) : 14;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(100, chartHeight - padTop - padBottom);

  const maxDataVal = Math.max(
    1,
    lastActual.cumulativeUsd,
    effectiveCap ?? 0,
    forecastHigh ?? 0,
    forecastMid ?? 0,
  );
  const yMax = maxDataVal * 1.12;

  const xForIndex = (idx: number) =>
    lastDayIndex > 0 ? padLeft + (idx / lastDayIndex) * plotW : padLeft;
  const yForValue = (val: number) =>
    padTop + plotH - Math.max(0, Math.min(1, val / yMax)) * plotH;

  const actualPolyline = actualPoints
    .map((p) => `${xForIndex(p.index).toFixed(1)},${yForValue(p.cumulativeUsd).toFixed(1)}`)
    .join(' ');
  const baselineY = padTop + plotH;
  const areaPath =
    actualPoints.length > 1
      ? `M ${xForIndex(actualPoints[0].index).toFixed(1)} ${baselineY.toFixed(1)} ` +
        actualPoints
          .map((p) => `L ${xForIndex(p.index).toFixed(1)} ${yForValue(p.cumulativeUsd).toFixed(1)}`)
          .join(' ') +
        ` L ${xForIndex(lastActual.index).toFixed(1)} ${baselineY.toFixed(1)} Z`
      : '';

  const todayX = xForIndex(lastActual.index);
  const todayY = yForValue(lastActual.cumulativeUsd);
  const endX = xForIndex(lastDayIndex);
  const forecastMidY = forecastMid !== null ? yForValue(forecastMid) : null;
  const forecastLowY = forecastLow !== null ? yForValue(forecastLow) : null;
  const forecastHighY = forecastHigh !== null ? yForValue(forecastHigh) : null;
  const capY = effectiveCap !== null ? yForValue(effectiveCap) : null;

  // Choose 4–5 clean x-axis tick indices without crowding on narrow screens.
  const tickIndices = useMemo(() => {
    const raw = isNarrow
      ? [0, Math.floor(lastDayIndex / 2), lastDayIndex]
      : [
          0,
          Math.min(7, lastDayIndex),
          Math.min(14, lastDayIndex),
          lastActual.index > 17 && lastActual.index < lastDayIndex - 3
            ? lastActual.index
            : Math.min(21, lastDayIndex),
          lastDayIndex,
        ];
    const deduped: number[] = [];
    for (const idx of raw) {
      if (idx < 0 || idx > lastDayIndex) continue;
      if (deduped.some((prev) => Math.abs(xForIndex(prev) - xForIndex(idx)) < 54)) continue;
      deduped.push(idx);
    }
    if (!deduped.includes(lastDayIndex) && deduped.length > 0) {
      const last = deduped[deduped.length - 1];
      if (Math.abs(xForIndex(last) - xForIndex(lastDayIndex)) < 54) {
        deduped[deduped.length - 1] = lastDayIndex;
      } else {
        deduped.push(lastDayIndex);
      }
    }
    return deduped;
  }, [isNarrow, lastActual.index, lastDayIndex, plotW]);

  // Avoid label collision between "Today $X", the Cap line, and the upward dashed forecast line.
  const todayLabelText = `${isPastMonth ? 'Total' : 'Today'} ${fmtActual(lastActual.cumulativeUsd)}`;
  const forecastSlopesUp = hasForecastTail && forecastMidY !== null && forecastMidY < todayY - 4;
  const todayLabelAnchor: 'start' | 'middle' | 'end' =
    todayX < padLeft + 95
      ? 'start'
      : forecastSlopesUp || todayX > padLeft + plotW - 65
        ? 'end'
        : 'middle';
  const todayLabelX =
    todayLabelAnchor === 'start'
      ? Math.max(padLeft, todayX)
      : todayLabelAnchor === 'end'
        ? Math.min(padLeft + plotW, todayX - 10)
        : todayX - 10;
  const nearCap = capY !== null && Math.abs(todayY - capY) < 26;
  const todayLabelY =
    todayY < padTop + 20 || (nearCap && todayY >= capY!)
      ? Math.min(baselineY - 8, todayY + 20)
      : todayY - 12;

  const activePoint = activeIndex !== null ? actualPoints[activeIndex] ?? null : null;

  function handlePointerMove(e: MouseEvent<SVGSVGElement>) {
    if (actualPoints.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < actualPoints.length; i += 1) {
      const d = Math.abs(xForIndex(actualPoints[i].index) - relX);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    setActiveIndex(bestIdx);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (actualPoints.length === 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveIndex((prev) =>
        prev === null ? actualPoints.length - 1 : Math.min(actualPoints.length - 1, prev + 1),
      );
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveIndex((prev) =>
        prev === null ? Math.max(0, actualPoints.length - 2) : Math.max(0, prev - 1),
      );
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(actualPoints.length - 1);
    } else if (e.key === 'Escape') {
      setActiveIndex(null);
    }
  }

  const gradId = 'home-pace-area-fill';

  return (
    <div ref={wrapRef} className="w-full min-w-0">
      <div
        tabIndex={0}
        role="region"
        aria-label="Cumulative spend this billing period. Use left and right arrow keys to inspect each day."
        onKeyDown={handleKeyDown}
        onBlur={() => setActiveIndex(null)}
        className="relative rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
      >
        {activePoint ? (
          <div
            aria-live="polite"
            className="mb-1 flex flex-wrap items-baseline justify-between gap-2 text-small text-mid"
          >
            <span className="font-medium text-ink">{formatAxisDate(activePoint.date)}</span>
            <span className="font-mono-tabular">
              {fmtActual(activePoint.dailyUsd)} that day ·{' '}
              <strong className="font-semibold text-ink">
                {fmtActual(activePoint.cumulativeUsd)}
              </strong>{' '}
              total
            </span>
          </div>
        ) : null}

        <svg
          width={width}
          height={chartHeight}
          className="block overflow-visible select-none"
          onMouseMove={handlePointerMove}
          onMouseLeave={() => setActiveIndex(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--plot)" stopOpacity="0.14" />
              <stop offset="100%" stopColor="var(--plot)" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Bottom baseline */}
          <line
            x1={padLeft}
            y1={baselineY}
            x2={padLeft + plotW}
            y2={baselineY}
            stroke="var(--line)"
            strokeWidth={1}
          />

          {/* Horizontal dashed cap line with direct label */}
          {capY !== null && effectiveCap !== null ? (
            <g>
              <line
                x1={padLeft}
                y1={capY}
                x2={padLeft + plotW}
                y2={capY}
                stroke="var(--muted)"
                strokeWidth={1.25}
                strokeDasharray="4 4"
              />
              <text
                x={padLeft}
                y={Math.max(14, capY - 7)}
                fontSize={12}
                fontWeight={500}
                fill="var(--mid)"
              >
                Cap {fmtActual(effectiveCap)}
              </text>
            </g>
          ) : null}

          {/* Forecast likely range band + dashed mid line */}
          {hasForecastTail && forecastMidY !== null && forecastLowY !== null && forecastHighY !== null ? (
            <g>
              <polygon
                points={`${todayX.toFixed(1)},${todayY.toFixed(1)} ${endX.toFixed(1)},${forecastHighY.toFixed(1)} ${endX.toFixed(1)},${forecastLowY.toFixed(1)}`}
                fill="var(--plot)"
                fillOpacity={0.14}
              />
              <line
                x1={todayX}
                y1={todayY}
                x2={endX}
                y2={forecastMidY}
                stroke="var(--plot)"
                strokeWidth={2}
                strokeDasharray="4 4"
              />
              <circle cx={endX} cy={forecastMidY} r={3} fill="var(--plot)" />
              <text
                x={endX + 7}
                y={Math.min(baselineY - 4, Math.max(14, forecastMidY + 4))}
                fontSize={12}
                fontWeight={600}
                fill="var(--ink)"
              >
                {fmtForecastCompact(forecastMid!)}
              </text>
            </g>
          ) : null}

          {/* Cumulative actual area & solid line */}
          {areaPath ? <path d={areaPath} fill={`url(#${gradId})`} /> : null}
          {actualPoints.length > 1 ? (
            <polyline
              fill="none"
              stroke="var(--plot)"
              strokeWidth={2.25}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={actualPolyline}
            />
          ) : null}

          {/* Active hover / keyboard point */}
          {activePoint ? (
            <g>
              <line
                x1={xForIndex(activePoint.index)}
                y1={padTop}
                x2={xForIndex(activePoint.index)}
                y2={baselineY}
                stroke="var(--line-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <circle
                cx={xForIndex(activePoint.index)}
                cy={yForValue(activePoint.cumulativeUsd)}
                r={4.5}
                fill="var(--canvas)"
                stroke="var(--plot)"
                strokeWidth={2.25}
              />
            </g>
          ) : null}

          {/* Today / final point + direct label */}
          <circle cx={todayX} cy={todayY} r={4} fill="var(--plot)" stroke="var(--canvas)" strokeWidth={1.5} />
          {!activePoint ? (
            <text
              x={todayLabelX}
              y={todayLabelY}
              textAnchor={todayLabelAnchor}
              fontSize={12}
              fontWeight={600}
              fill="var(--ink)"
            >
              {todayLabelText}
            </text>
          ) : null}

          {/* X-axis date ticks */}
          {tickIndices.map((idx, i) => {
            const x = xForIndex(idx);
            const anchor =
              i === 0 ? 'start' : i === tickIndices.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={allMonthDates[idx]}
                x={x}
                y={baselineY + 20}
                textAnchor={anchor}
                fontSize={12}
                fill="var(--mid)"
              >
                {formatAxisDate(allMonthDates[idx])}
              </text>
            );
          })}
        </svg>
      </div>

      {/* Screen-reader data table for full keyboard / assistive technology parity */}
      <table className="sr-only">
        <caption>Daily cumulative spend for this billing period</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Daily spend</th>
            <th scope="col">Cumulative spend</th>
          </tr>
        </thead>
        <tbody>
          {actualPoints.map((p) => (
            <tr key={p.date}>
              <td>{formatAxisDate(p.date)}</td>
              <td>{fmtActual(p.dailyUsd)}</td>
              <td>{fmtActual(p.cumulativeUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
