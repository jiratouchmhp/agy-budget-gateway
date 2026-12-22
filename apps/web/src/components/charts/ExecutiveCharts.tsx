import { useMemo, useState, type ReactNode } from 'react';
import type {
  AdoptionFunnelStage,
  HourlyDemandPoint,
  ModelSpendBreakdown,
  PreviousPeriodDailyPoint,
  RankedScopeSummary,
  SpendDistributionBucket,
  TokenCostBreakdown,
} from '@agy/shared';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatPercent,
  formatShortDate,
  formatTokens,
  isLocalDisplayCurrencyActive,
} from '../../utils/format';
import { ModelVendorIcon } from '../icons/BrandIcons';

function formatCurrency(usd: number | null | undefined, decimals?: number): string {
  return formatDisplayCurrency(usd, {
    decimals: isLocalDisplayCurrencyActive() ? undefined : decimals,
  });
}

function InfoDot({ tip }: { tip: string }) {
  return (
    <span
      title={tip}
      className="grid size-3.5 shrink-0 cursor-help place-items-center rounded-full border-[1.5px] border-muted/75 text-[9px] leading-none font-semibold text-muted"
    >
      i
    </span>
  );
}

function CardTitle({ title, tip, right }: { title: string; tip: string; right?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <h3 className="flex items-center gap-1.5 text-[15.5px] leading-6 font-semibold tracking-[-0.015em] text-ink">
        <span>{title}</span>
        <InfoDot tip={tip} />
      </h3>
      {right}
    </div>
  );
}

function DeltaPill({
  current,
  previous,
  invertGood = false,
  customLabel,
}: {
  current: number;
  previous?: number;
  invertGood?: boolean;
  customLabel?: string;
}) {
  if (customLabel) {
    return (
      <span className="rounded-md bg-positive-soft px-1.5 py-0.5 text-[12.5px] leading-4 font-semibold text-positive tabular-nums">
        {customLabel}
      </span>
    );
  }
  if (previous === undefined || previous <= 0) {
    return (
      <span className="rounded-md bg-well px-1.5 py-0.5 text-[12px] leading-4 font-medium text-mid tabular-nums">
        {current > 0 ? 'Active' : 'Baseline'}
      </span>
    );
  }
  const pct = ((current - previous) / previous) * 100;
  const isUp = pct >= 0;
  const isPositiveOutcome = invertGood ? !isUp : isUp;
  return (
    <span
      className={cn(
        'rounded-md px-1.5 py-0.5 text-[12.5px] leading-4 font-semibold tabular-nums',
        isPositiveOutcome
          ? 'bg-positive-soft text-positive'
          : 'bg-well text-mid',
      )}
    >
      {isUp ? '↗' : '↘'} {Math.abs(pct).toFixed(0)}%
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * 1. Full-Width Hero Trend Panel (Pocket Studio ReplyTrendPanel geometry)
 * -------------------------------------------------------------------------*/

type HeroMetric = 'spend' | 'burnup' | 'anatomy' | 'savings' | 'tokens' | 'requests';

export interface UnifiedTrendPoint {
  date: string;
  totalUsd: number;
  requestCount: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd?: number;
  totalTokens?: number;
  inputCostUsd?: number;
  cachedInputCostUsd?: number;
  outputCostUsd?: number;
  thinkingCostUsd?: number;
  firstPartyUsd?: number;
  thirdPartyUsd?: number;
}

function buildSmoothBezierPath(values: number[], width: number, height: number, maxVal: number): string {
  if (values.length === 0) return '';
  const padTop = 14;
  const padBottom = 10;
  const usableH = height - padTop - padBottom;
  const safeMax = Math.max(maxVal, 1e-6);
  const toY = (v: number) => padTop + usableH - (Math.max(0, v) / safeMax) * usableH;

  if (values.length === 1) {
    const y = toY(values[0]);
    return `M0 ${y.toFixed(2)} H${width}`;
  }
  const step = width / (values.length - 1);
  return values.reduce((d, v, i) => {
    const x = i * step;
    const y = toY(v);
    if (i === 0) return `M${x.toFixed(2)} ${y.toFixed(2)}`;
    const prevX = (i - 1) * step;
    const prevY = toY(values[i - 1]);
    const midX = (prevX + x) / 2;
    return `${d} C${midX.toFixed(2)} ${prevY.toFixed(2)} ${midX.toFixed(2)} ${y.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`;
  }, '');
}

interface SpendTrendHeroPanelProps {
  dailySeries: UnifiedTrendPoint[];
  previousDailySeries?: PreviousPeriodDailyPoint[];
  previousSpendUsd?: number;
  previousRequests?: number;
  previousCacheSavingsUsd?: number;
  effectiveBudgetUsd?: number | null;
  downgradePct?: number;
  hardStopPct?: number;
  subtitle: string;
}

export function SpendTrendHeroPanel({
  dailySeries,
  previousDailySeries = [],
  previousSpendUsd = 0,
  previousRequests = 0,
  previousCacheSavingsUsd = 0,
  effectiveBudgetUsd = null,
  downgradePct = 90,
  hardStopPct = 100,
  subtitle,
}: SpendTrendHeroPanelProps) {
  const [metric, setMetric] = useState<HeroMetric>('spend');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const chartW = 1200;
  const chartH = 152;

  const hasBudgetRunway = effectiveBudgetUsd !== null && effectiveBudgetUsd > 0;
  const hasAnatomyBreakdown = dailySeries.some(
    (d) =>
      (d.inputCostUsd ?? 0) > 0 ||
      (d.outputCostUsd ?? 0) > 0 ||
      (d.thinkingCostUsd ?? 0) > 0 ||
      (d.cachedInputCostUsd ?? 0) > 0,
  );

  const {
    currentValues,
    previousValues,
    budgetRunwayValues,
    headline,
    previousLabel,
    currentTotal,
    previousTotal,
  } = useMemo(() => {
    const cumulative: number[] = [];
    let acc = 0;
    for (const d of dailySeries) {
      acc += d.totalUsd;
      cumulative.push(acc);
    }
    const runway =
      hasBudgetRunway && dailySeries.length > 0
        ? dailySeries.map((_, idx) =>
            ((idx + 1) / Math.max(1, dailySeries.length)) * (effectiveBudgetUsd ?? 0),
          )
        : [];

    const curVals =
      metric === 'burnup'
        ? cumulative
        : dailySeries.map((d) =>
            metric === 'spend' || metric === 'anatomy'
              ? d.totalUsd
              : metric === 'savings'
                ? d.cacheSavingsUsd + (d.downgradeSavingsUsd ?? 0)
                : metric === 'tokens'
                  ? (d.totalTokens ?? 0)
                  : d.requestCount,
          );
    const prevVals = dailySeries.map((_, idx) => {
      const p = previousDailySeries[idx];
      if (!p) return 0;
      if (metric === 'spend') return p.totalUsd;
      if (metric === 'requests') return p.requestCount;
      return 0;
    });
    const sumCur =
      metric === 'burnup'
        ? (cumulative[cumulative.length - 1] ?? 0)
        : curVals.reduce((a, b) => a + b, 0);
    const sumPrev =
      metric === 'spend' || metric === 'anatomy'
        ? previousSpendUsd
        : metric === 'requests'
          ? previousRequests
          : metric === 'savings'
            ? previousCacheSavingsUsd
            : 0;

    const fmtVal = (v: number) =>
      metric === 'requests'
        ? Math.round(v).toLocaleString('en-US')
        : metric === 'tokens'
          ? formatTokens(v)
          : formatCurrency(v, v < 10 ? 2 : 0);

    return {
      currentValues: curVals,
      previousValues: prevVals,
      budgetRunwayValues: runway,
      headline: fmtVal(sumCur),
      previousLabel:
        metric === 'burnup' && hasBudgetRunway
          ? `${formatCurrency(effectiveBudgetUsd ?? 0, 0)} scope budget cap`
          : metric === 'tokens'
            ? `${dailySeries.length}-day total tokens`
            : `${fmtVal(sumPrev)} previous period`,
      currentTotal: sumCur,
      previousTotal: sumPrev,
    };
  }, [
    dailySeries,
    previousDailySeries,
    metric,
    previousSpendUsd,
    previousRequests,
    previousCacheSavingsUsd,
    effectiveBudgetUsd,
    hasBudgetRunway,
  ]);

  const budgetCeilingRef =
    metric === 'burnup' && hasBudgetRunway ? (effectiveBudgetUsd ?? 0) : 0;
  const maxVal = Math.max(1, ...currentValues, ...previousValues, budgetCeilingRef) * 1.12;
  const currentPath = buildSmoothBezierPath(currentValues, chartW, chartH, maxVal);
  const previousPath =
    (metric === 'spend' || metric === 'requests') && previousValues.some((v) => v > 0)
      ? buildSmoothBezierPath(previousValues, chartW, chartH, maxVal)
      : metric === 'burnup' && budgetRunwayValues.length > 0
        ? buildSmoothBezierPath(budgetRunwayValues, chartW, chartH, maxVal)
        : '';

  const padTop = 14;
  const padBottom = 10;
  const usableH = chartH - padTop - padBottom;
  const yOf = (v: number) => padTop + usableH - (Math.max(0, v) / maxVal) * usableH;
  const lastVal = currentValues[currentValues.length - 1] ?? 0;
  const lastY = yOf(lastVal);

  const activePoint = hoverIdx !== null ? dailySeries[hoverIdx] : null;
  const activePrev = hoverIdx !== null ? previousDailySeries[hoverIdx] : null;
  const activeX =
    hoverIdx !== null && dailySeries.length > 1
      ? (hoverIdx / (dailySeries.length - 1)) * chartW
      : chartW;
  const activeY = hoverIdx !== null ? yOf(currentValues[hoverIdx] ?? 0) : lastY;

  // Show up to 7 evenly distributed x-axis date ticks
  const axisTicks = useMemo(() => {
    if (dailySeries.length <= 7) return dailySeries.map((d) => formatShortDate(d.date));
    const count = 7;
    const out: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const idx = Math.round((i * (dailySeries.length - 1)) / (count - 1));
      out.push(formatShortDate(dailySeries[idx].date));
    }
    return out;
  }, [dailySeries]);

  const titles: Record<HeroMetric, string> = {
    spend: 'Inference spend',
    burnup: 'Cumulative burn-up vs. budget',
    anatomy: 'Daily token cost anatomy',
    savings: 'Optimization savings',
    tokens: 'Token volume',
    requests: 'Request volume',
  };

  const tabOptions: Array<readonly [HeroMetric, string]> = [
    ['spend', 'Spend'],
    ['burnup', 'Burn-Up'],
    ...(hasAnatomyBreakdown ? ([['anatomy', 'Anatomy']] as const) : []),
    ['savings', 'Savings & ROI'],
    ['tokens', 'Tokens'],
    ['requests', 'Requests'],
  ];

  const capLineY =
    metric === 'burnup' && hasBudgetRunway
      ? yOf(((effectiveBudgetUsd ?? 0) * hardStopPct) / 100)
      : null;
  const dgLineY =
    metric === 'burnup' && hasBudgetRunway
      ? yOf(((effectiveBudgetUsd ?? 0) * downgradePct) / 100)
      : null;

  return (
    <article className="ledger-surface flex min-h-[296px] flex-col p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <CardTitle
              title={titles[metric]}
              tip="Consolidated Vertex AI Pay-As-You-Go telemetry across the selected scope and period"
            />
            <div
              role="tablist"
              aria-label="Trend metric"
              className="inline-flex flex-wrap rounded-lg bg-well p-0.5 text-[12px]"
            >
              {tabOptions.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={metric === id}
                  onClick={() => setMetric(id)}
                  className={cn(
                    'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                    metric === id
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <p className="mt-1.5 flex flex-wrap items-center gap-4 text-[13px] leading-5 text-mid">
            <span>{subtitle}</span>
            {metric === 'anatomy' ? (
              <>
                <span className="flex items-center gap-1.5 text-[12px]">
                  <span className="size-2 rounded-[2px] bg-blue-5" />
                  Uncached In
                </span>
                <span className="flex items-center gap-1.5 text-[12px]">
                  <span className="size-2 rounded-[2px] bg-blue-4" />
                  Output
                </span>
                <span className="flex items-center gap-1.5 text-[12px]">
                  <span className="size-2 rounded-[2px] bg-blue-3" />
                  Thinking
                </span>
                <span className="flex items-center gap-1.5 text-[12px]">
                  <span className="size-2 rounded-[2px] bg-blue-2" />
                  Cached In
                </span>
              </>
            ) : metric === 'burnup' ? (
              <>
                <span className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-blue-4" />
                  Cumulative spend
                </span>
                {hasBudgetRunway ? (
                  <span className="flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-previous" />
                    Linear budget runway
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <span className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-blue-4" />
                  This period
                </span>
                {metric === 'spend' || metric === 'requests' ? (
                  <span className="flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-previous" />
                    Previous period
                  </span>
                ) : null}
              </>
            )}
          </p>
        </div>

        <div className="flex flex-col items-end">
          <p className="flex items-center gap-2.5">
            <span className="text-[30px] leading-9 font-bold tracking-[-0.02em] text-ink tabular-nums">
              {headline}
            </span>
            {metric === 'burnup' && hasBudgetRunway ? (
              <DeltaPill
                current={currentTotal}
                customLabel={`${Math.round((currentTotal / Math.max(effectiveBudgetUsd ?? 1, 0.01)) * 100)}% of cap`}
              />
            ) : (
              <DeltaPill
                current={currentTotal}
                previous={previousTotal}
                invertGood={metric === 'spend' || metric === 'anatomy'}
              />
            )}
          </p>
          <p className="mt-1 text-[13px] leading-5 text-mid tabular-nums">{previousLabel}</p>
        </div>
      </div>

      {/* Native Smooth Bezier SVG Area Chart or Stacked Daily Cost Anatomy */}
      <div
        className="relative mt-auto pt-4"
        data-testid="spend-area-chart"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          if (dailySeries.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)));
          const idx = Math.round(ratio * (dailySeries.length - 1));
          setHoverIdx(idx);
        }}
      >
        {metric === 'anatomy' ? (
          <div className="flex h-[152px] items-end gap-1.5 pt-2">
            {dailySeries.map((pt, idx) => {
              const barH = Math.max(
                pt.totalUsd > 0 ? 4 : 0,
                Math.round((pt.totalUsd / maxVal) * 140),
              );
              const denom = Math.max(pt.totalUsd, 1e-9);
              const inPct = ((pt.inputCostUsd ?? 0) / denom) * 100;
              const outPct = ((pt.outputCostUsd ?? 0) / denom) * 100;
              const thinkPct = ((pt.thinkingCostUsd ?? 0) / denom) * 100;
              const cachePct = ((pt.cachedInputCostUsd ?? 0) / denom) * 100;
              return (
                <div
                  key={pt.date}
                  className={cn(
                    'flex h-full flex-1 flex-col justify-end rounded-t-md bg-well/40 transition-opacity',
                    hoverIdx !== null && hoverIdx !== idx && 'opacity-55',
                  )}
                >
                  {barH > 0 ? (
                    <div
                      style={{ height: `${barH}px` }}
                      className="flex w-full flex-col-reverse overflow-hidden rounded-t-md"
                    >
                      {inPct > 0 ? <span style={{ height: `${inPct}%` }} className="w-full bg-blue-5" /> : null}
                      {outPct > 0 ? <span style={{ height: `${outPct}%` }} className="w-full bg-blue-4" /> : null}
                      {thinkPct > 0 ? <span style={{ height: `${thinkPct}%` }} className="w-full bg-blue-3" /> : null}
                      {cachePct > 0 ? <span style={{ height: `${cachePct}%` }} className="w-full bg-blue-2" /> : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <>
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              preserveAspectRatio="none"
              className="block h-[152px] w-full overflow-visible"
            >
              <defs>
                <linearGradient id="pocket-trend-fade" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="var(--blue-4)" stopOpacity="0.18" />
                  <stop offset="1" stopColor="var(--blue-4)" stopOpacity="0" />
                </linearGradient>
              </defs>
              {[0.25, 0.5, 0.75].map((f) => (
                <line
                  key={f}
                  x1="0"
                  x2={chartW}
                  y1={chartH * f}
                  y2={chartH * f}
                  stroke="var(--line)"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {dgLineY !== null ? (
                <line
                  x1="0"
                  x2={chartW}
                  y1={dgLineY}
                  y2={dgLineY}
                  stroke="#d97706"
                  strokeOpacity="0.5"
                  strokeWidth="1"
                  strokeDasharray="4 4"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {capLineY !== null ? (
                <line
                  x1="0"
                  x2={chartW}
                  y1={capLineY}
                  y2={capLineY}
                  stroke="#dc2626"
                  strokeOpacity="0.55"
                  strokeWidth="1.25"
                  strokeDasharray="4 3"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {previousPath ? (
                <path
                  d={previousPath}
                  fill="none"
                  stroke="var(--previous)"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {currentPath ? (
                <>
                  <path d={`${currentPath} V${chartH} H0 Z`} fill="url(#pocket-trend-fade)" />
                  <path
                    d={currentPath}
                    fill="none"
                    stroke="var(--blue-4)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              ) : null}
              {hoverIdx !== null ? (
                <line
                  x1={activeX}
                  x2={activeX}
                  y1={0}
                  y2={chartH}
                  stroke="var(--blue-2)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>

            {/* Crisp non-distorted endpoint / active hover marker */}
            <span
              style={{
                left: `${(activeX / chartW) * 100}%`,
                top: `calc(1rem + ${(activeY / chartH) * 152}px)`,
              }}
              className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-2.5 rounded-full bg-blue-4 ring-2 ring-card"
            />
          </>
        )}

        {/* Floating Interactive Tooltip */}
        {activePoint && hoverIdx !== null ? (
          <div
            style={{
              left: `${Math.min(82, Math.max(12, (activeX / chartW) * 100))}%`,
            }}
            className="pointer-events-none absolute top-0 z-20 -translate-x-1/2 rounded-xl border border-line bg-card px-3 py-2 text-[11.5px] shadow-[var(--shadow-popover)]"
          >
            <p className="font-semibold text-ink">{formatShortDate(activePoint.date)}</p>
            <div className="mt-1 space-y-0.5 font-mono-tabular text-mid">
              {metric === 'burnup' ? (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <span>Cumulative</span>
                    <strong className="text-ink">
                      {formatCurrency(currentValues[hoverIdx] ?? 0, 2)}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Day spend</span>
                    <span>{formatCurrency(activePoint.totalUsd, 2)}</span>
                  </div>
                  {budgetRunwayValues[hoverIdx] !== undefined ? (
                    <div className="flex items-center justify-between gap-4 text-muted">
                      <span>Linear pace</span>
                      <span>{formatCurrency(budgetRunwayValues[hoverIdx], 2)}</span>
                    </div>
                  ) : null}
                </>
              ) : metric === 'anatomy' ? (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <span>Total</span>
                    <strong className="text-ink">{formatCurrency(activePoint.totalUsd, 3)}</strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Uncached In</span>
                    <span>{formatCurrency(activePoint.inputCostUsd ?? 0, 3)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Output</span>
                    <span>{formatCurrency(activePoint.outputCostUsd ?? 0, 3)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Thinking</span>
                    <span>{formatCurrency(activePoint.thinkingCostUsd ?? 0, 3)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Cached In</span>
                    <span>{formatCurrency(activePoint.cachedInputCostUsd ?? 0, 3)}</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <span>Spend</span>
                    <strong className="text-ink">{formatCurrency(activePoint.totalUsd, 2)}</strong>
                  </div>
                  {activePoint.totalTokens !== undefined ? (
                    <div className="flex items-center justify-between gap-4">
                      <span>Tokens</span>
                      <span>{formatTokens(activePoint.totalTokens)}</span>
                    </div>
                  ) : activePoint.firstPartyUsd !== undefined ? (
                    <div className="flex items-center justify-between gap-4">
                      <span>1P / 3P</span>
                      <span>
                        {formatCurrency(activePoint.firstPartyUsd, 2)} /{' '}
                        {formatCurrency(activePoint.thirdPartyUsd ?? 0, 2)}
                      </span>
                    </div>
                  ) : null}
                  <div className="flex items-center justify-between gap-4">
                    <span>Requests</span>
                    <span>{activePoint.requestCount.toLocaleString('en-US')}</span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span>Cache saved</span>
                    <span className="text-positive">
                      {formatCurrency(activePoint.cacheSavingsUsd, 2)}
                    </span>
                  </div>
                  {(activePoint.downgradeSavingsUsd ?? 0) > 0 ? (
                    <div className="flex items-center justify-between gap-4">
                      <span>Downgrade saved</span>
                      <span className="text-positive">
                        {formatCurrency(activePoint.downgradeSavingsUsd ?? 0, 2)}
                      </span>
                    </div>
                  ) : null}
                  {activePrev ? (
                    <div className="flex items-center justify-between gap-4 border-t border-line pt-0.5 text-muted">
                      <span>Prior ({formatShortDate(activePrev.date)})</span>
                      <span>{formatCurrency(activePrev.totalUsd, 2)}</span>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 flex justify-between text-[12px] leading-4 text-mid">
        {axisTicks.map((d, i) => (
          <span key={`${d}-${i}`}>{d}</span>
        ))}
      </div>
    </article>
  );
}

/* ---------------------------------------------------------------------------
 * 2. Stepped Funnel Tile (Pocket Studio PipelineTile geometry — .hatch + sloped ramps)
 * -------------------------------------------------------------------------*/

const FUNNEL_FILLS = ['bg-blue-2', 'bg-blue-3', 'bg-blue-4', 'bg-blue-5'];
const FUNNEL_H = 112;
const RAMP_W = 10;
const BAR_R = 8;

export function AdoptionFunnelTile({
  stages,
  previousActiveUsers,
  onInspectPeople,
}: {
  stages: AdoptionFunnelStage[];
  previousActiveUsers?: number;
  onInspectPeople?: () => void;
}) {
  const provisioned = stages[0]?.count ?? 0;
  const active = stages[1]?.count ?? 0;
  const adoptionPct = provisioned > 0 ? Math.round((active / provisioned) * 100) : 0;
  const maxCount = Math.max(1, ...stages.map((s) => s.count));
  const barHeight = (count: number) =>
    count <= 0 ? 12 : Math.max(BAR_R + 6, Math.round((count / maxCount) * FUNNEL_H));

  return (
    <article className="ledger-surface flex h-[372px] flex-col p-6">
      <CardTitle
        title="Adoption & governance"
        tip="Progression across all provisioned users from active adoption to prompt caching and budget guardrails"
        right={
          onInspectPeople ? (
            <button
              type="button"
              onClick={onInspectPeople}
              className="text-[12px] font-medium text-plot hover:underline"
            >
              People
            </button>
          ) : null
        }
      />

      <div className="mt-5">
        <p className="flex items-center gap-2.5">
          <span className="text-[30px] leading-9 font-bold tracking-[-0.02em] text-ink tabular-nums">
            {active.toLocaleString('en-US')}
          </span>
          <DeltaPill
            current={active}
            previous={previousActiveUsers}
            customLabel={previousActiveUsers ? undefined : `${adoptionPct}% active`}
          />
        </p>
        <p className="mt-1.5 text-[13px] leading-5 text-mid tabular-nums">
          of {provisioned.toLocaleString('en-US')} provisioned users
        </p>
      </div>

      <div className="mt-auto flex">
        {stages.map((s, i) => {
          const next = stages[i + 1];
          const h = barHeight(s.count);
          return (
            <div
              key={s.id}
              title={`${s.label}: ${s.count.toLocaleString('en-US')} users (${s.sharePct}%)`}
              className="flex flex-1 flex-col border-l border-line first:border-l-0"
            >
              <div className="px-1.5">
                <span className="block truncate text-[11px] leading-4 text-muted">{s.label}</span>
                <b className="mt-0.5 block text-[14.5px] leading-5 font-semibold text-ink tabular-nums">
                  {s.count.toLocaleString('en-US')}
                </b>
              </div>
              <div className="mt-3 flex items-end" style={{ height: FUNNEL_H }}>
                <div
                  className={cn(
                    'hatch flex-1 rounded-t-lg transition-all duration-300',
                    FUNNEL_FILLS[i % FUNNEL_FILLS.length],
                  )}
                  style={{ height: h }}
                />
                {next ? (
                  <svg
                    aria-hidden="true"
                    viewBox={`0 0 ${RAMP_W} ${FUNNEL_H}`}
                    className="block shrink-0"
                    style={{ width: RAMP_W, height: FUNNEL_H }}
                  >
                    <polygon
                      points={`0,${FUNNEL_H - h + BAR_R} ${RAMP_W},${FUNNEL_H - barHeight(next.count) + BAR_R} ${RAMP_W},${FUNNEL_H} 0,${FUNNEL_H}`}
                      fill="var(--blue-1)"
                    />
                  </svg>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </article>
  );
}

/* ---------------------------------------------------------------------------
 * 3. Striped Stacked Mix Tile (Pocket Studio LeadSourcesTile geometry)
 * -------------------------------------------------------------------------*/

type MixMode = 'models' | 'units' | 'tokens';
const MIX_FILLS = ['bg-blue-5', 'bg-blue-4', 'bg-blue-3', 'bg-blue-2', 'bg-blue-1', 'bg-well'];

export function CostMixTile({
  models,
  businessUnits,
  tokenMix,
  totalSpendUsd,
  previousSpendUsd,
  onSelectBu,
}: {
  models: ModelSpendBreakdown[];
  businessUnits: RankedScopeSummary[];
  tokenMix?: TokenCostBreakdown;
  totalSpendUsd: number;
  previousSpendUsd?: number;
  onSelectBu?: (buId: string) => void;
}) {
  const [mode, setMode] = useState<MixMode>('models');

  const items = useMemo(() => {
    if (mode === 'tokens' && tokenMix) {
      const denom = Math.max(tokenMix.totalUsd, 1e-6);
      const raw = [
        { id: 'in', label: 'Uncached Input', share: (tokenMix.inputCostUsd / denom) * 100, value: tokenMix.inputCostUsd },
        { id: 'out', label: 'Output', share: (tokenMix.outputCostUsd / denom) * 100, value: tokenMix.outputCostUsd },
        { id: 'think', label: 'Thinking', share: (tokenMix.thinkingCostUsd / denom) * 100, value: tokenMix.thinkingCostUsd },
        { id: 'cache', label: 'Cached Input', share: (tokenMix.cachedInputCostUsd / denom) * 100, value: tokenMix.cachedInputCostUsd },
      ];
      return raw.map((r, i) => ({
        ...r,
        share: tokenMix.totalUsd > 0 ? Number(r.share.toFixed(1)) : 0,
        fill: MIX_FILLS[i],
        clickable: false,
      }));
    }

    if (mode === 'units') {
      const buSum = businessUnits.reduce((s, b) => s + b.spendUsd, 0);
      const total = Math.max(totalSpendUsd, buSum);
      const top = businessUnits.slice(0, 5);
      const topSum = top.reduce((s, b) => s + b.spendUsd, 0);
      const restSpend = Math.max(0, total - topSum);
      const list = top.map((b, i) => ({
        id: b.scopeId,
        label: b.name,
        share: total > 0 ? Number(((b.spendUsd / total) * 100).toFixed(1)) : 0,
        value: b.spendUsd,
        fill: MIX_FILLS[i],
        clickable: Boolean(onSelectBu),
      }));
      if (restSpend > 0.01) {
        list.push({
          id: 'other',
          label: 'Other / archived',
          share: total > 0 ? Number(((restSpend / total) * 100).toFixed(1)) : 0,
          value: restSpend,
          fill: 'bg-well',
          clickable: false,
        });
      }
      return list;
    }

    const top = models.slice(0, 5);
    const restShare = models.slice(5).reduce((s, m) => s + m.sharePct, 0);
    const list = top.map((m, i) => ({
      id: m.modelId,
      label: m.displayName,
      share: m.sharePct,
      value: m.spendUsd,
      fill: MIX_FILLS[i],
      clickable: false,
    }));
    if (restShare > 0.1) {
      list.push({
        id: 'other',
        label: 'Other models',
        share: Number(restShare.toFixed(1)),
        value: models.slice(5).reduce((s, m) => s + m.spendUsd, 0),
        fill: 'bg-well',
        clickable: false,
      });
    }
    return list;
  }, [mode, models, businessUnits, tokenMix, totalSpendUsd, onSelectBu]);

  const hasData = items.some((i) => i.share > 0);

  return (
    <article className="ledger-surface flex h-[372px] flex-col p-6">
      <CardTitle
        title="Cost mix"
        tip="Share of settled gateway spend by Model, Business Unit, or 4-way token pricing component"
        right={
          <div className="inline-flex rounded-md bg-well p-0.5 text-[11px]">
            {(
              [
                ['models', 'Models'],
                ['units', 'Units'],
                ['tokens', 'Tokens'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setMode(id)}
                className={cn(
                  'rounded px-1.5 py-0.5 font-medium transition-colors',
                  mode === id ? 'bg-card text-ink shadow-2xs' : 'text-mid hover:text-ink',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        }
      />

      <div className="mt-5">
        <p className="flex items-center gap-2.5">
          <span className="text-[30px] leading-9 font-bold tracking-[-0.02em] text-ink tabular-nums">
            {formatCurrency(totalSpendUsd, totalSpendUsd < 10 ? 2 : 0)}
          </span>
          <DeltaPill current={totalSpendUsd} previous={previousSpendUsd} invertGood />
        </p>
        <p className="mt-1.5 text-[13px] leading-5 text-mid tabular-nums">
          {tokenMix ? `${formatTokens(tokenMix.totalTokens)} total tokens` : 'Settled spend share'}
        </p>
      </div>

      <div className="mt-auto">
        <div className="flex h-6 gap-1">
          {hasData ? (
            items
              .filter((s) => s.share > 0)
              .map((s) => (
                <span
                  key={s.id}
                  title={`${s.label}: ${formatCurrency(s.value, 2)} (${s.share}%)`}
                  className={cn('rounded-md', s.fill, s.fill !== 'bg-well' && 'hatch')}
                  style={{ flexGrow: Math.max(s.share, 2) }}
                />
              ))
          ) : (
            <span className="flex-1 rounded-md bg-well" />
          )}
        </div>

        <ul className="mt-4 flex flex-col gap-1.5 text-[13px] leading-5">
          {items.length === 0 ? (
            <li className="text-[12.5px] text-muted">No settled spend recorded in this window</li>
          ) : (
            items.slice(0, 6).map((s) => (
              <li key={s.id} className="flex items-center gap-2.5">
                {mode === 'models' && s.id !== 'other' ? (
                  <ModelVendorIcon modelId={s.id} size={13} />
                ) : (
                  <span className={cn('size-2.5 shrink-0 rounded-[3px]', s.fill)} />
                )}
                {s.clickable && onSelectBu ? (
                  <button
                    type="button"
                    onClick={() => onSelectBu(s.id)}
                    className="truncate text-left text-ink hover:text-plot hover:underline"
                  >
                    {s.label}
                  </button>
                ) : (
                  <span className="truncate text-ink">{s.label}</span>
                )}
                <span className="ml-auto shrink-0 text-mid tabular-nums">{s.share.toFixed(0)}%</span>
              </li>
            ))
          )}
        </ul>
      </div>
    </article>
  );
}

/* ---------------------------------------------------------------------------
 * 4. Well-Backed Distribution Tile (Pocket Studio TouchpointsTile geometry)
 * -------------------------------------------------------------------------*/

export function SpendDistributionTile({
  buckets,
  medianSpendUsd,
  activeUsersCount,
  onSelectBucket,
}: {
  buckets: SpendDistributionBucket[];
  medianSpendUsd: number;
  activeUsersCount: number;
  onSelectBucket?: () => void;
}) {
  const maxUsers = Math.max(1, ...buckets.map((b) => b.userCount));

  return (
    <article className="ledger-surface flex h-[372px] flex-col p-6">
      <CardTitle
        title="Spend per user"
        tip="Distribution of monthly spend across all provisioned users — designed for 1,000+ user visibility"
        right={
          onSelectBucket ? (
            <button
              type="button"
              onClick={onSelectBucket}
              className="text-[12px] font-medium text-plot hover:underline"
            >
              Directory
            </button>
          ) : null
        }
      />

      <div className="mt-5">
        <p className="flex items-center gap-2.5">
          <span className="text-[30px] leading-9 font-bold tracking-[-0.02em] text-ink tabular-nums">
            {formatCurrency(medianSpendUsd, 2)}
          </span>
          <span className="rounded-md bg-positive-soft px-1.5 py-0.5 text-[12.5px] leading-4 font-semibold text-positive tabular-nums">
            median
          </span>
        </p>
        <p className="mt-1.5 text-[13px] leading-5 text-mid tabular-nums">
          {activeUsersCount.toLocaleString('en-US')} active spender
          {activeUsersCount === 1 ? '' : 's'} this month
        </p>
      </div>

      <div className="mt-auto">
        <div className="flex h-[144px] items-end gap-2">
          {buckets.map((b) => {
            const pctH =
              b.userCount > 0 ? Math.max(10, Math.round((b.userCount / maxUsers) * 100)) : 4;
            return (
              <div
                key={b.id}
                title={`${b.label}: ${b.userCount.toLocaleString('en-US')} users (${b.sharePct}%)`}
                className="flex h-full flex-1 items-end rounded-[10px] bg-well"
              >
                <div
                  className={cn(
                    'w-full rounded-[10px] transition-all duration-300',
                    b.userCount === 0
                      ? 'bg-transparent'
                      : b.isPeak
                        ? 'bg-blue-4'
                        : 'bg-blue-2',
                  )}
                  style={{ height: `${pctH}%` }}
                />
              </div>
            );
          })}
        </div>
        <div className="mt-2 flex text-[10.5px] leading-4 text-mid">
          {buckets.map((b) => (
            <span key={b.id} className="flex-1 truncate text-center">
              {b.label.replace('$', '')}
            </span>
          ))}
        </div>
      </div>
    </article>
  );
}

/* ---------------------------------------------------------------------------
 * 5. 24-Hour Demand Histogram Tile (Pocket Studio AfterHoursTile geometry)
 * -------------------------------------------------------------------------*/

export function HourlyDemandTile({
  hourlySeries,
  timezone = 'UTC',
}: {
  hourlySeries: HourlyDemandPoint[];
  timezone?: string;
}) {
  const safeHours: HourlyDemandPoint[] =
    hourlySeries.length === 24
      ? hourlySeries
      : Array.from({ length: 24 }, (_, hour) => ({
          hour,
          requests: 0,
          usd: 0,
          tokens: 0,
          isOfficeHour: hour >= 9 && hour < 17,
        }));

  const maxReqs = Math.max(1, ...safeHours.map((h) => h.requests));
  const officeReqs = safeHours
    .filter((h) => h.isOfficeHour)
    .reduce((sum, h) => sum + h.requests, 0);
  const afterReqs = safeHours
    .filter((h) => !h.isOfficeHour)
    .reduce((sum, h) => sum + h.requests, 0);
  const totalReqs = officeReqs + afterReqs;
  const afterPct = totalReqs > 0 ? Math.round((afterReqs / totalReqs) * 100) : 0;

  return (
    <article className="ledger-surface flex h-[372px] flex-col p-6">
      <CardTitle
        title="24-hour demand"
        tip={`Gateway request volume by hour (${timezone}) — separates core coding hours (9am–5pm) from after-hours & automated agent runs`}
      />

      <div className="mt-5">
        <p className="flex items-center gap-2.5">
          <span className="text-[30px] leading-9 font-bold tracking-[-0.02em] text-ink tabular-nums">
            {formatPercent(afterPct, 0)}
          </span>
          <span className="rounded-md bg-well px-1.5 py-0.5 text-[12.5px] leading-4 font-semibold text-mid tabular-nums">
            after-hours
          </span>
        </p>
        <p className="mt-1.5 text-[13px] leading-5 text-mid tabular-nums">
          {totalReqs.toLocaleString('en-US')} total requests ({timezone})
        </p>
      </div>

      <div className="mt-auto">
        <div className="flex h-[118px] items-end gap-[3px]">
          {safeHours.map((h) => {
            const pctH = h.requests > 0 ? Math.max(8, Math.round((h.requests / maxReqs) * 100)) : 5;
            const hourLabel = `${h.hour.toString().padStart(2, '0')}:00 ${timezone}`;
            return (
              <i
                key={h.hour}
                title={`${hourLabel}: ${h.requests.toLocaleString('en-US')} reqs · ${formatCurrency(h.usd, 2)}`}
                className={cn(
                  'block flex-1 rounded-[3px] transition-all duration-300',
                  h.requests === 0
                    ? 'bg-well'
                    : h.isOfficeHour
                      ? 'bg-blue-4'
                      : 'bg-blue-2',
                )}
                style={{ height: `${pctH}%` }}
              />
            );
          })}
        </div>

        <div className="mt-2 flex justify-between text-[12px] leading-4 text-mid">
          <span>12 am</span>
          <span>9 am</span>
          <span>5 pm</span>
          <span>12 am</span>
        </div>

        <div className="mt-2.5 flex flex-wrap gap-4 text-[12px] leading-4 text-ink/80 tabular-nums">
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-blue-4" />
            Office hours {officeReqs.toLocaleString('en-US')}
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-blue-2" />
            After hours {afterReqs.toLocaleString('en-US')}
          </span>
        </div>
      </div>
    </article>
  );
}
