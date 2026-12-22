import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { formatDisplayCurrency, type DisplayCurrency } from '@agy/shared';

export interface InboxDailyBarsProps {
  title: string;
  daily: ReadonlyArray<{ date: string; usd: number }>;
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

function formatDayShort(dateKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  return `${SHORT_MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}`;
}

/**
 * 14-day daily spend bar chart for the Inbox reading pane.
 * Drawn at exact container width via ResizeObserver (1:1 CSS pixels, >= 12px labels).
 */
export function InboxDailyBars({
  title,
  daily,
  currency,
  exchangeRateToUsd,
}: InboxDailyBarsProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(260);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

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

  const fmtMoney = (usd: number) =>
    formatDisplayCurrency(usd, { currency, exchangeRateToUsd, summary: true });

  const maxUsd = Math.max(0, ...daily.map((d) => d.usd));
  const chartHeight = 96;
  const padTop = 8;
  const padBottom = 22;
  const plotH = chartHeight - padTop - padBottom;
  const count = Math.max(1, daily.length);
  const gap = width < 220 ? 3 : 5;
  const barW = Math.max(6, (width - gap * (count - 1)) / count);

  const activePoint = activeIdx !== null ? daily[activeIdx] ?? null : null;

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (daily.length === 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveIdx((prev) => (prev === null ? daily.length - 1 : Math.min(daily.length - 1, prev + 1)));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveIdx((prev) => (prev === null ? Math.max(0, daily.length - 2) : Math.max(0, prev - 1)));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIdx(daily.length - 1);
    } else if (e.key === 'Escape') {
      setActiveIdx(null);
    }
  }

  return (
    <div ref={wrapRef} className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-body font-semibold text-ink">{title}</h3>
        {activePoint ? (
          <span aria-live="polite" className="font-mono-tabular text-caption text-mid">
            {formatDayShort(activePoint.date)}: {fmtMoney(activePoint.usd)}
          </span>
        ) : null}
      </div>

      {daily.length === 0 || maxUsd <= 0 ? (
        <p className="mt-2 text-small text-mid">No spend recorded in the last 14 days.</p>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-label={`${title} daily spend chart. Use left and right arrow keys to inspect each day.`}
          onKeyDown={handleKeyDown}
          onBlur={() => setActiveIdx(null)}
          className="mt-2 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          <svg
            width={width}
            height={chartHeight}
            className="block select-none"
            onMouseLeave={() => setActiveIdx(null)}
          >
            {daily.map((pt, i) => {
              const x = i * (barW + gap);
              const h = pt.usd > 0 ? Math.max(4, (pt.usd / maxUsd) * plotH) : 2;
              const y = padTop + plotH - h;
              const isSelected = activeIdx === i;
              return (
                <g
                  key={pt.date}
                  onMouseEnter={() => setActiveIdx(i)}
                >
                  {/* Full-height hit target for smooth hover */}
                  <rect
                    x={x}
                    y={padTop}
                    width={barW}
                    height={plotH}
                    fill="transparent"
                  />
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={Math.min(3, barW / 2)}
                    fill={
                      pt.usd <= 0
                        ? 'var(--well)'
                        : isSelected
                          ? 'var(--plot-hover)'
                          : 'var(--blue-4)'
                    }
                    opacity={activeIdx !== null && !isSelected ? 0.55 : 1}
                  />
                </g>
              );
            })}

            {/* First and last day labels at 12px */}
            <text x={0} y={chartHeight - 4} textAnchor="start" fontSize={12} fill="var(--mid)">
              {formatDayShort(daily[0].date)}
            </text>
            <text x={width} y={chartHeight - 4} textAnchor="end" fontSize={12} fill="var(--mid)">
              {formatDayShort(daily[daily.length - 1].date)}
            </text>
          </svg>
        </div>
      )}

      {daily.length > 0 ? (
        <table className="sr-only">
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Spend</th>
            </tr>
          </thead>
          <tbody>
            {daily.map((pt) => (
              <tr key={pt.date}>
                <td>{formatDayShort(pt.date)}</td>
                <td>{fmtMoney(pt.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
