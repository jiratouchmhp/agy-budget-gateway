import React, { useId, useRef } from 'react';
import { Minus, TrendingDown, TrendingUp } from 'lucide-react';

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/* ============================================================================
 * 1. AttachedKpiTabStrip (Preline Analytics 4-up attached top-border KPI strip)
 * ========================================================================== */

export interface AttachedKpiTabItem {
  id: string;
  label: string;
  value: string;
  delta?: string;
  deltaDirection?: 'up' | 'down' | 'flat';
  deltaPositive?: boolean;
  subtext?: string;
  icon?: React.ReactNode;
  badge?: string;
}

export interface AttachedKpiTabStripProps {
  items: AttachedKpiTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  className?: string;
}

export function AttachedKpiTabStrip({
  items,
  activeId,
  onSelect,
  className = '',
}: AttachedKpiTabStripProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const colsClass =
    items.length <= 2
      ? 'grid-cols-1 sm:grid-cols-2'
      : items.length === 3
        ? 'grid-cols-1 sm:grid-cols-3'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4';

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (items.length <= 1) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const nextIdx = (index + 1) % items.length;
      onSelect(items[nextIdx].id);
      tabRefs.current[nextIdx]?.focus();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const prevIdx = (index - 1 + items.length) % items.length;
      onSelect(items[prevIdx].id);
      tabRefs.current[prevIdx]?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label="Overview metrics"
      className={`grid ${colsClass} divide-y divide-line border-b border-line bg-card sm:divide-x sm:divide-y-0 ${className}`}
    >
      {items.map((item, idx) => {
        const isActive = item.id === activeId;
        const direction = item.deltaDirection ?? 'flat';
        const isGood =
          item.deltaPositive !== undefined
            ? item.deltaPositive
            : direction === 'up'
              ? true
              : direction === 'down'
                ? false
                : undefined;

        const deltaIconColor =
          isGood === true
            ? 'text-teal'
            : isGood === false
              ? 'text-status-blocked'
              : 'text-muted';

        return (
          <button
            key={item.id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={isActive}
            data-active={isActive ? 'true' : 'false'}
            onClick={() => onSelect(item.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`preline-kpi-tab group flex min-w-0 flex-col justify-between border-t-4 hover:bg-well/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/50 ${
              isActive ? 'border-t-plot' : 'border-t-transparent'
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-muted">
                {item.icon ? (
                  <span className="shrink-0 text-muted transition-colors group-hover:text-ink">
                    {item.icon}
                  </span>
                ) : null}
                <span className="truncate">{item.label}</span>
              </div>
              {item.badge ? (
                <span className="shrink-0 whitespace-nowrap rounded-full border border-line bg-well px-1.5 py-0.5 text-[10px] font-medium text-mid">
                  {item.badge}
                </span>
              ) : null}
            </div>

            <div className="mt-2.5 flex items-baseline justify-between gap-2">
              <span className="truncate text-[24px] font-medium leading-tight tracking-tight text-ink tabular-nums-strict">
                {item.value}
              </span>
              {item.delta ? (
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-mid tabular-nums-strict">
                  {direction === 'up' ? (
                    <TrendingUp className={`h-3.5 w-3.5 ${deltaIconColor}`} aria-hidden="true" />
                  ) : direction === 'down' ? (
                    <TrendingDown className={`h-3.5 w-3.5 ${deltaIconColor}`} aria-hidden="true" />
                  ) : (
                    <Minus className={`h-3.5 w-3.5 ${deltaIconColor}`} aria-hidden="true" />
                  )}
                  <span>{item.delta}</span>
                </span>
              ) : null}
            </div>

            {item.subtext ? (
              <p className="mt-1.5 truncate text-[11.5px] text-muted">{item.subtext}</p>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/* ============================================================================
 * 2. SparklineKpiCard (Preline CRM inline sparkline KPI card)
 * ========================================================================== */

export interface SparklineKpiCardProps {
  label: string;
  value: string;
  points?: number[];
  delta?: string;
  deltaDirection?: 'up' | 'down' | 'flat';
  baseline?: string;
  icon?: React.ReactNode;
  onClick?: () => void;
  className?: string;
}

export function SparklineKpiCard({
  label,
  value,
  points,
  delta,
  deltaDirection = 'flat',
  baseline,
  icon,
  onClick,
  className = '',
}: SparklineKpiCardProps) {
  const gradientId = useId();

  const sparkSvg = (() => {
    if (!points || points.length < 2) return null;
    const width = 96;
    const height = 32;
    const padX = 2;
    const padY = 4;
    const finitePoints = points.map((p) => (Number.isFinite(p) ? p : 0));
    const minVal = Math.min(...finitePoints);
    const maxVal = Math.max(...finitePoints);
    const range = maxVal - minVal;

    const coords = finitePoints.map((pt, idx) => {
      const x = padX + (idx / (finitePoints.length - 1)) * (width - padX * 2);
      const y =
        range === 0
          ? height / 2
          : padY + (1 - (pt - minVal) / range) * (height - padY * 2);
      return { x, y };
    });

    const linePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaPath = [
      `M ${coords[0].x.toFixed(1)} ${(height - 1).toFixed(1)}`,
      ...coords.map((c) => `L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`),
      `L ${coords[coords.length - 1].x.toFixed(1)} ${(height - 1).toFixed(1)}`,
      'Z',
    ].join(' ');

    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-8 w-24 shrink-0 overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--plot)" stopOpacity="0.18" />
            <stop offset="100%" stopColor="var(--plot)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line
          x1={padX}
          y1={height / 2}
          x2={width - padX}
          y2={height / 2}
          stroke="var(--line)"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
        <path d={areaPath} fill={`url(#${gradientId})`} />
        <polyline
          fill="none"
          stroke="var(--plot)"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={linePoints}
        />
      </svg>
    );
  })();

  const innerContent = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-muted">
          {label}
        </span>
        {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
      </div>

      <div className="mt-2.5 flex items-center justify-between gap-3">
        <span className="truncate text-[24px] font-semibold leading-tight tracking-tight text-ink tabular-nums-strict">
          {value}
        </span>
        {sparkSvg}
      </div>

      {delta || baseline ? (
        <div className="mt-3 flex min-w-0 items-center gap-2">
          {delta ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-well px-2 py-0.5 text-[11px] font-medium text-ink tabular-nums-strict">
              {deltaDirection === 'up' ? (
                <TrendingUp className="h-3 w-3 text-teal" aria-hidden="true" />
              ) : deltaDirection === 'down' ? (
                <TrendingDown className="h-3 w-3 text-status-blocked" aria-hidden="true" />
              ) : (
                <Minus className="h-3 w-3 text-muted" aria-hidden="true" />
              )}
              <span>{delta}</span>
            </span>
          ) : null}
          {baseline ? (
            <span className="truncate text-[11.5px] text-muted">{baseline}</span>
          ) : null}
        </div>
      ) : null}
    </>
  );

  const baseClasses = `preline-card p-4 transition-colors ${className}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${baseClasses} w-full text-left hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40`}
      >
        {innerContent}
      </button>
    );
  }

  return <div className={baseClasses}>{innerContent}</div>;
}

/* ============================================================================
 * 3. BarOverlayLeaderboard (Preline Analytics Goal Conversions / Devices)
 * ========================================================================== */

export interface BarOverlayLeaderboardRow {
  id: string;
  label: string;
  sublabel?: string;
  icon?: React.ReactNode;
  sharePct: number;
  primaryValue: string;
  secondaryValue?: string;
  onClick?: () => void;
}

export interface BarOverlayLeaderboardProps {
  title: string;
  subtitle?: string;
  columns?: [string, string, string?];
  rows: BarOverlayLeaderboardRow[];
  footerLabel?: string;
  onFooterClick?: () => void;
  headerRight?: React.ReactNode;
  emptyText?: string;
  className?: string;
}

export function BarOverlayLeaderboard({
  title,
  subtitle,
  columns,
  rows,
  footerLabel,
  onFooterClick,
  headerRight,
  emptyText = 'No activity recorded for this range.',
  className = '',
}: BarOverlayLeaderboardProps) {
  const hasSecondary = Boolean(columns?.[2]) || rows.some((r) => r.secondaryValue !== undefined);

  return (
    <section className={`preline-card flex flex-col overflow-hidden ${className}`}>
      <header className="flex items-start justify-between gap-3 px-5 pb-3 pt-4">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-ink">{title}</h3>
          {subtitle ? <p className="mt-0.5 truncate text-xs text-muted">{subtitle}</p> : null}
        </div>
        {headerRight ? <div className="shrink-0">{headerRight}</div> : null}
      </header>

      {columns && rows.length > 0 ? (
        <div className="flex items-center gap-3 px-5 pb-2 text-[11px] font-medium uppercase tracking-wider text-muted">
          <span className="min-w-0 flex-1 truncate">{columns[0]}</span>
          <span className="w-[76px] shrink-0 text-right">{columns[1]}</span>
          {hasSecondary ? (
            <span className="w-[60px] shrink-0 text-right">{columns[2] ?? ''}</span>
          ) : null}
        </div>
      ) : null}

      <div className="flex-1 space-y-1.5 px-5 pb-4">
        {rows.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted">{emptyText}</div>
        ) : (
          rows.map((row) => {
            const pct = clampPct(row.sharePct);
            const barWidth = pct > 0 ? Math.max(4, pct) : 0;

            const rowContent = (
              <>
                <div className="relative min-w-0 flex-1 overflow-hidden rounded-md px-2.5 py-1.5">
                  {barWidth > 0 ? (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 left-0 rounded-md bg-blue-1 transition-[width] duration-300 ease-out"
                      style={{ width: `${barWidth}%` }}
                    />
                  ) : null}
                  <div className="relative z-10 flex min-w-0 items-center gap-2">
                    {row.icon ? <span className="shrink-0 text-mid">{row.icon}</span> : null}
                    <span className="truncate text-[13px] font-medium text-ink">{row.label}</span>
                    {row.sublabel ? (
                      <span className="truncate text-[11.5px] text-muted">{row.sublabel}</span>
                    ) : null}
                  </div>
                </div>

                <span className="w-[76px] shrink-0 text-right text-[13px] font-medium text-ink tabular-nums-strict">
                  {row.primaryValue}
                </span>

                {hasSecondary ? (
                  <span className="w-[60px] shrink-0 text-right text-xs text-muted tabular-nums-strict">
                    {row.secondaryValue ?? '—'}
                  </span>
                ) : null}
              </>
            );

            if (row.onClick) {
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={row.onClick}
                  className="group flex w-full items-center gap-3 rounded-md text-left transition-colors hover:bg-well/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                >
                  {rowContent}
                </button>
              );
            }

            return (
              <div key={row.id} className="flex items-center gap-3">
                {rowContent}
              </div>
            );
          })
        )}
      </div>

      {footerLabel && onFooterClick ? (
        <button
          type="button"
          onClick={onFooterClick}
          className="w-full border-t border-line px-5 py-3 text-center text-xs font-medium text-plot transition-colors hover:bg-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40"
        >
          {footerLabel}
        </button>
      ) : null}
    </section>
  );
}

/* ============================================================================
 * 4. SegmentedMicroMeter (Preline Analytics 10-block / CRM 5-block micro-meter)
 * ========================================================================== */

export interface SegmentedMicroMeterProps {
  valuePct: number;
  segments?: number;
  tone?: 'primary' | 'healthy' | 'alert' | 'blocked';
  label?: string;
  valueText?: string;
  className?: string;
}

const MICRO_METER_TONE: Record<NonNullable<SegmentedMicroMeterProps['tone']>, string> = {
  primary: 'bg-plot',
  healthy: 'bg-positive',
  alert: 'bg-amber-500 dark:bg-amber-400',
  blocked: 'bg-red-500 dark:bg-red-400',
};

export function SegmentedMicroMeter({
  valuePct,
  segments = 10,
  tone = 'primary',
  label,
  valueText,
  className = '',
}: SegmentedMicroMeterProps) {
  const clamped = clampPct(valuePct);
  const count = Math.max(2, Math.min(40, Math.round(segments)));
  const filledCount = clamped > 0 ? Math.max(1, Math.round((clamped / 100) * count)) : 0;
  const activeColor = MICRO_METER_TONE[tone];
  const gapClass = count > 12 ? 'gap-[3px]' : 'gap-1';

  return (
    <div className={className}>
      {label || valueText ? (
        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
          {label ? <span className="truncate text-muted">{label}</span> : <span />}
          {valueText ? (
            <span className="shrink-0 font-medium text-ink tabular-nums-strict">{valueText}</span>
          ) : null}
        </div>
      ) : null}
      <div
        role="progressbar"
        aria-valuenow={Math.round(clamped)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label ?? 'Utilization meter'}
        className={`flex w-full items-center ${gapClass}`}
      >
        {Array.from({ length: count }, (_, idx) => (
          <span
            key={idx}
            aria-hidden="true"
            className={`h-2 flex-1 rounded-[2px] transition-colors duration-200 ${
              idx < filledCount ? activeColor : 'bg-well dark:bg-line/80'
            }`}
          />
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
 * 5. SignalStrengthBars (Preline Analytics/CMS 3-bar vertical signal indicator)
 * ========================================================================== */

export type SignalStrengthLevel =
  | 'healthy'
  | 'good'
  | 'high'
  | 'medium'
  | 'low'
  | 'info'
  | 'poor';

export interface SignalStrengthBarsProps {
  level: SignalStrengthLevel;
  label?: string;
  className?: string;
}

const SIGNAL_CONFIG: Record<
  SignalStrengthLevel,
  { filled: number; colorClass: string; defaultLabel: string }
> = {
  healthy: { filled: 3, colorClass: 'bg-positive', defaultLabel: 'Healthy' },
  good: { filled: 3, colorClass: 'bg-plot', defaultLabel: 'Good' },
  high: { filled: 3, colorClass: 'bg-red-500 dark:bg-red-400', defaultLabel: 'High' },
  medium: { filled: 2, colorClass: 'bg-orange-500 dark:bg-orange-400', defaultLabel: 'Medium' },
  low: { filled: 1, colorClass: 'bg-amber-400 dark:bg-amber-400', defaultLabel: 'Low' },
  poor: { filled: 1, colorClass: 'bg-red-500 dark:bg-red-400', defaultLabel: 'Poor' },
  info: { filled: 0, colorClass: 'bg-line-strong', defaultLabel: 'Informational' },
};

const BAR_HEIGHTS = ['h-[6px]', 'h-[9px]', 'h-[12px]'] as const;

export function SignalStrengthBars({
  level,
  label,
  className = '',
}: SignalStrengthBarsProps) {
  const cfg = SIGNAL_CONFIG[level];

  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`}>
      <span
        role={label ? undefined : 'img'}
        aria-label={label ? undefined : cfg.defaultLabel}
        aria-hidden={label ? 'true' : undefined}
        className="inline-flex h-[12px] shrink-0 items-end gap-[2px]"
      >
        {BAR_HEIGHTS.map((heightClass, idx) => (
          <span
            key={heightClass}
            className={`w-[3px] rounded-[1px] ${heightClass} ${
              idx < cfg.filled ? cfg.colorClass : 'bg-line-strong/80 dark:bg-line'
            }`}
          />
        ))}
      </span>
      {label ? <span className="text-xs font-medium text-mid">{label}</span> : null}
    </span>
  );
}

/* ============================================================================
 * 6. ProportionalSegmentBar (Preline Analytics Incidents horizontal pill bar)
 * ========================================================================== */

export interface ProportionalSegmentItem {
  id: string;
  label: string;
  count: number | string;
  pct: number;
  colorClass: string;
  hatched?: boolean;
  signalLevel?: 'high' | 'medium' | 'low' | 'healthy' | 'info';
}

export interface ProportionalSegmentBarProps {
  segments: ProportionalSegmentItem[];
  className?: string;
}

export function ProportionalSegmentBar({
  segments,
  className = '',
}: ProportionalSegmentBarProps) {
  const positiveSegments = segments.filter((s) => Number.isFinite(s.pct) && s.pct > 0);
  const totalPct = positiveSegments.reduce((acc, s) => acc + s.pct, 0);

  const legendGridClass =
    segments.length <= 1
      ? 'grid-cols-1'
      : segments.length === 2
        ? 'grid-cols-2'
        : segments.length === 3
          ? 'grid-cols-3'
          : 'grid-cols-2 sm:grid-cols-4';

  return (
    <div className={className}>
      <div
        role="img"
        aria-label="Proportional distribution bar"
        className="flex h-2 w-full items-center gap-1 overflow-hidden rounded-full"
      >
        {totalPct <= 0 ? (
          <div className="h-full w-full rounded-full bg-well" />
        ) : (
          positiveSegments.map((seg) => {
            const widthPct = (seg.pct / totalPct) * 100;
            const isNeutralHatch =
              seg.hatched &&
              (!seg.colorClass ||
                seg.colorClass.includes('well') ||
                seg.colorClass.includes('line') ||
                seg.colorClass.includes('slate-200') ||
                seg.colorClass.includes('gray-200'));
            const sliceClass = seg.hatched
              ? isNeutralHatch
                ? 'preline-hatch'
                : `${seg.colorClass} hatch`
              : seg.colorClass;

            return (
              <div
                key={seg.id}
                title={`${seg.label}: ${seg.count} (${Math.round(seg.pct)}%)`}
                className={`h-full min-w-[6px] rounded-full transition-[width] duration-300 ease-out ${sliceClass}`}
                style={{ width: `${widthPct}%` }}
              />
            );
          })
        )}
      </div>

      {segments.length > 0 ? (
        <div className={`mt-4 grid gap-4 ${legendGridClass}`}>
          {segments.map((seg) => (
            <div key={seg.id} className="min-w-0">
              <div className="truncate text-xl font-semibold leading-tight tracking-tight text-ink tabular-nums-strict">
                {seg.count}
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-1.5">
                {seg.signalLevel ? (
                  <SignalStrengthBars level={seg.signalLevel} />
                ) : (
                  <span
                    aria-hidden="true"
                    className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                      seg.hatched ? 'preline-hatch border border-line-strong' : seg.colorClass
                    }`}
                  />
                )}
                <span className="truncate text-xs text-muted">{seg.label}</span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ============================================================================
 * 7. SemiCircleArcGauge (Preline CRM 180-degree semi-circle SVG gauge)
 * ========================================================================== */

export interface SemiCircleArcSegment {
  label: string;
  value: string;
  sharePct: number;
  color: string;
}

export interface SemiCircleArcGaugeProps {
  valuePct: number;
  headline: string;
  delta?: string;
  deltaPositive?: boolean;
  subtitle?: string;
  segments?: SemiCircleArcSegment[];
  className?: string;
}

function describeSemiArc(
  cx: number,
  cy: number,
  r: number,
  startFrac: number,
  endFrac: number,
): string {
  const s = Math.max(0, Math.min(1, startFrac));
  const e = Math.max(s, Math.min(1, endFrac));
  const startAngle = Math.PI * (1 - s);
  const endAngle = Math.PI * (1 - e);
  const x1 = cx + r * Math.cos(startAngle);
  const y1 = cy - r * Math.sin(startAngle);
  const x2 = cx + r * Math.cos(endAngle);
  const y2 = cy - r * Math.sin(endAngle);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

export function SemiCircleArcGauge({
  valuePct,
  headline,
  delta,
  deltaPositive = true,
  subtitle,
  segments,
  className = '',
}: SemiCircleArcGaugeProps) {
  const clamped = clampPct(valuePct);
  const cx = 110;
  const cy = 108;
  const r = 84;
  const strokeWidth = 18;

  const trackPath = describeSemiArc(cx, cy, r, 0, 1);

  const validSegments = (segments ?? []).filter(
    (s) => Number.isFinite(s.sharePct) && s.sharePct > 0,
  );
  const sumSegmentPct = validSegments.reduce((acc, s) => acc + s.sharePct, 0);

  const arcPaths: Array<{ key: string; d: string; color: string; label: string }> = [];

  if (validSegments.length > 0 && sumSegmentPct > 0) {
    const divisor = sumSegmentPct > 100 ? sumSegmentPct : 100;
    const gapFrac = validSegments.length > 1 ? 0.008 : 0;
    let cursor = 0;

    validSegments.forEach((seg, idx) => {
      const span = seg.sharePct / divisor;
      const start = idx === 0 ? cursor : cursor + gapFrac / 2;
      const end =
        idx === validSegments.length - 1
          ? Math.min(1, cursor + span)
          : Math.min(1, cursor + span - gapFrac / 2);
      cursor += span;
      if (end > start + 0.002) {
        arcPaths.push({
          key: `${seg.label}-${idx}`,
          d: describeSemiArc(cx, cy, r, start, end),
          color: seg.color,
          label: `${seg.label}: ${seg.value}`,
        });
      }
    });
  } else if (clamped > 0) {
    arcPaths.push({
      key: 'primary',
      d: describeSemiArc(cx, cy, r, 0, clamped / 100),
      color: 'var(--plot)',
      label: `${Math.round(clamped)}%`,
    });
  }

  return (
    <div className={className}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-2xl font-semibold leading-tight tracking-tight text-ink tabular-nums-strict">
          {headline}
        </span>
        {delta ? (
          <span
            className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums-strict ${
              deltaPositive ? 'text-teal' : 'text-status-blocked'
            }`}
          >
            {deltaPositive ? (
              <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <TrendingDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{delta}</span>
          </span>
        ) : null}
      </div>
      {subtitle ? <p className="mt-0.5 text-xs text-muted">{subtitle}</p> : null}

      <div className="mt-3 flex justify-center">
        <svg
          viewBox="0 0 220 120"
          className="h-auto w-full max-w-[230px]"
          role="img"
          aria-label={`${headline}${subtitle ? ` — ${subtitle}` : ''}`}
        >
          <path
            d={trackPath}
            fill="none"
            stroke="var(--well)"
            strokeWidth={strokeWidth}
            strokeLinecap="butt"
          />
          {arcPaths.map((arc) => (
            <path
              key={arc.key}
              d={arc.d}
              fill="none"
              stroke={arc.color}
              strokeWidth={strokeWidth}
              strokeLinecap="butt"
            >
              <title>{arc.label}</title>
            </path>
          ))}
        </svg>
      </div>

      {segments && segments.length > 0 ? (
        <div className="mt-3 grid grid-cols-2 gap-x-5 gap-y-3">
          {segments.map((seg, idx) => (
            <div key={`${seg.label}-${idx}`} className="min-w-0">
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: seg.color }}
                />
                <span className="truncate text-sm font-semibold text-ink tabular-nums-strict">
                  {seg.value}
                </span>
              </div>
              <p className="mt-0.5 truncate pl-4 text-xs text-muted">{seg.label}</p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/* ============================================================================
 * 8. QuotaDonutRing (Preline Analytics sidebar monthly quota donut ring)
 * ========================================================================== */

export interface QuotaDonutRingProps {
  pct: number;
  size?: number;
  strokeWidth?: number;
  tone?: 'primary' | 'alert' | 'blocked';
  className?: string;
}

const DONUT_TONE_STROKE: Record<NonNullable<QuotaDonutRingProps['tone']>, string> = {
  primary: 'var(--plot)',
  alert: 'var(--status-alert)',
  blocked: 'var(--status-blocked)',
};

export function QuotaDonutRing({
  pct,
  size = 44,
  strokeWidth = 5,
  tone = 'primary',
  className = '',
}: QuotaDonutRingProps) {
  const clamped = clampPct(pct);
  const center = size / 2;
  const radius = Math.max(1, (size - strokeWidth) / 2);
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={`${Math.round(clamped)}% of quota used`}
      className={`shrink-0 ${className}`}
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="var(--line)"
        strokeWidth={strokeWidth}
      />
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={DONUT_TONE_STROKE[tone]}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${center} ${center})`}
        className="transition-[stroke-dashoffset] duration-300 ease-out"
      />
    </svg>
  );
}

/* ============================================================================
 * 9. PrelineEmptyState (Preline zero-data card-stack placeholder)
 * ========================================================================== */

export interface PrelineEmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  icon?: React.ReactNode;
  className?: string;
}

export function PrelineEmptyState({
  title,
  description,
  actionLabel,
  onAction,
  icon,
  className = '',
}: PrelineEmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center px-6 py-10 text-center ${className}`}
    >
      {icon ? (
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-well text-muted">
          {icon}
        </div>
      ) : (
        <svg
          width="136"
          height="84"
          viewBox="0 0 136 84"
          fill="none"
          aria-hidden="true"
          className="mb-4"
        >
          {/* Back stacked card */}
          <rect
            x="22"
            y="8"
            width="92"
            height="30"
            rx="7"
            fill="var(--well)"
            stroke="var(--line)"
            strokeWidth="1"
          />
          <rect x="32" y="18" width="24" height="4" rx="2" fill="var(--line-strong)" />
          <rect x="32" y="26" width="44" height="3" rx="1.5" fill="var(--line)" />

          {/* Middle card */}
          <rect
            x="14"
            y="24"
            width="108"
            height="34"
            rx="8"
            fill="var(--card)"
            stroke="var(--line)"
            strokeWidth="1"
          />
          <circle cx="28" cy="41" r="6" fill="var(--well)" stroke="var(--line-strong)" />
          <rect x="40" y="36" width="38" height="4" rx="2" fill="var(--line-strong)" />
          <rect x="40" y="44" width="60" height="3" rx="1.5" fill="var(--well)" />

          {/* Front foreground card */}
          <rect
            x="6"
            y="42"
            width="124"
            height="36"
            rx="8"
            fill="var(--card)"
            stroke="var(--line-strong)"
            strokeWidth="1"
          />
          <rect x="16" y="52" width="16" height="16" rx="4" fill="var(--well)" />
          <rect x="38" y="55" width="48" height="4" rx="2" fill="var(--line-strong)" />
          <rect x="38" y="63" width="34" height="3" rx="1.5" fill="var(--line)" />
          <rect x="98" y="56" width="22" height="8" rx="4" fill="var(--well)" />
        </svg>
      )}

      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted">{description}</p>

      {actionLabel && onAction ? (
        <button type="button" onClick={onAction} className="ledger-btn-primary mt-4">
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

/* ============================================================================
 * 10. PropertyGridRow (Preline CRM Notion-style 2-column drawer property row)
 * ========================================================================== */

export interface PropertyGridRowProps {
  icon?: React.ReactNode;
  label: string;
  children: React.ReactNode;
  className?: string;
}

export function PropertyGridRow({
  icon,
  label,
  children,
  className = '',
}: PropertyGridRowProps) {
  return (
    <div
      className={`grid grid-cols-1 items-center gap-1.5 border-b border-line/70 py-2 last:border-b-0 sm:grid-cols-[130px_minmax(0,1fr)] sm:gap-3 ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted">
        {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
        <span className="truncate">{label}</span>
      </div>
      <div className="min-w-0 text-[13px] text-ink">{children}</div>
    </div>
  );
}
