/**
 * FinOps visualizations for AI coding spend:
 *  - ModelEfficiencyMatrixChart (% Spend vs % Requests, blended rate, cache health)
 *  - ParetoConcentrationCard (spend concentration curve + Top 10%/20% share)
 *  - UnitEconomicsTrendPanel (daily rate per 1M tokens, cache hit %, reasoning share %, spend/active person)
 *  - WhatIfImpactChart (before/after monthly run-rate & 4-lever savings breakdown)
 */

import { useMemo, useState } from 'react';
import type {
  DisplayCurrency,
  ModelEfficiencyRow,
  SpendConcentrationSummary,
  UnitEconomicsDailyPoint,
  WhatIfScenarioResult,
} from '@agy/shared';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatPercent,
  formatShortDate,
  formatUsdSubtitle,
} from '../../utils/format';

// ---------------------------------------------------------------------------
// 1. ModelEfficiencyMatrixChart — Cost Share vs Request Volume
// ---------------------------------------------------------------------------

export function ModelEfficiencyMatrixChart({
  models,
  displayCurrency,
  exchangeRateToUsd,
  flat = false,
}: {
  models: ModelEfficiencyRow[];
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  /** When true, renders without an outer card border (for hairline-separated sections). */
  flat?: boolean;
}) {
  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });

  return (
    <article
      className={cn(
        'flex flex-col justify-between',
        flat ? '' : 'ledger-surface p-6',
      )}
      data-testid="model-efficiency-matrix"
    >
      <div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-lead font-semibold text-ink">
              Model spend compared with request share
            </h3>
            <p className="mt-0.5 text-small text-muted">
              Models where spend share is much higher than request share are the main routing candidates.
            </p>
          </div>
          <div className="flex items-center gap-4 text-caption text-mid">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-[2px] bg-blue-5" />
              Spend share
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-[2px] bg-blue-2" />
              Request share
            </span>
          </div>
        </div>

        {models.length === 0 ? (
          <p className="py-8 text-small text-muted">
            No model activity in this period yet.
          </p>
        ) : (
          <div className="mt-5 space-y-4">
            {models.slice(0, 7).map((m) => {
              const highSkew = m.spendToVolumeRatio >= 2.0 && m.spendSharePct >= 20;
              return (
                <div key={m.modelId} className="space-y-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-body">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-2">
                      <span className="font-medium text-ink">{m.displayName}</span>
                      {highSkew ? (
                        <span className="font-mono-tabular text-caption font-medium text-status-alert">
                          {m.spendToVolumeRatio.toFixed(1)}× spend to volume
                        </span>
                      ) : null}
                    </span>
                    <span className="font-mono-tabular text-small text-mid">
                      <strong
                        title={formatUsdSubtitle(m.totalUsd, 2) ?? undefined}
                        className="font-semibold text-ink"
                      >
                        {fmtMoney(m.totalUsd, Math.abs(m.totalUsd) >= 100 ? 0 : 2)}
                      </strong>{' '}
                      · {fmtMoney(m.effectiveUsdPer1mTokens)} / 1M tokens ·{' '}
                      {m.cacheHitRatePct.toFixed(0)}% cached
                    </span>
                  </div>

                  {/* Dual aligned horizontal bars: Spend % vs Request % */}
                  <div className="space-y-1">
                    <div className="flex items-center gap-2.5">
                      <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-well">
                        <div
                          style={{
                            width: `${Math.min(100, Math.max(m.spendSharePct > 0 ? 2 : 0, m.spendSharePct))}%`,
                          }}
                          className="h-full rounded-full bg-blue-5"
                        />
                      </div>
                      <span className="w-11 text-right font-mono-tabular text-caption font-medium text-ink">
                        {m.spendSharePct.toFixed(0)}%
                      </span>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                        <div
                          style={{
                            width: `${Math.min(100, Math.max(m.requestSharePct > 0 ? 2 : 0, m.requestSharePct))}%`,
                          }}
                          className="h-full rounded-full bg-blue-2"
                        />
                      </div>
                      <span className="w-11 text-right font-mono-tabular text-caption text-muted">
                        {m.requestSharePct.toFixed(0)}%
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {models.length > 0 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-small text-muted tabular-nums">
          <span>
            Showing top {Math.min(models.length, 7)} of {models.length} active models
          </span>
          <span>
            Highest reasoning share:{' '}
            <strong className="font-medium text-ink">
              {[...models].sort((a, b) => b.thinkingCostSharePct - a.thinkingCostSharePct)[0]
                ?.displayName ?? 'None'}
            </strong>
          </span>
        </div>
      ) : null}
    </article>
  );
}

// ---------------------------------------------------------------------------
// 2. ParetoConcentrationCard — Spend Concentration Curve & Power-User Skew
// ---------------------------------------------------------------------------

export function ParetoConcentrationCard({
  concentration,
  displayCurrency,
  exchangeRateToUsd,
  flat = false,
}: {
  concentration: SpendConcentrationSummary;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  flat?: boolean;
}) {
  const fmtWhole = (usd: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals: Math.abs(usd) >= 100 || usd === 0 ? 0 : 2,
    });

  // Coordinate grid inside SVG; all text labels render in HTML so font size never scales below 12px.
  const w = 400;
  const h = 140;
  const padT = 8;
  const padB = 8;
  const plotH = h - padT - padB;

  const toX = (pct: number) => (pct / 100) * w;
  const toY = (pct: number) => padT + plotH - (pct / 100) * plotH;

  const curvePath = useMemo(() => {
    const pts = concentration.paretoCurve;
    if (pts.length < 2) return '';
    return pts
      .map(
        (p, idx) =>
          `${idx === 0 ? 'M' : 'L'}${toX(p.userPct).toFixed(1)} ${toY(p.spendPct).toFixed(1)}`,
      )
      .join(' ');
  }, [concentration.paretoCurve]);

  const areaPath = curvePath
    ? `${curvePath} L${toX(100).toFixed(1)} ${toY(0).toFixed(1)} L${toX(0).toFixed(1)} ${toY(0).toFixed(1)} Z`
    : '';

  const p20 = concentration.paretoCurve.find((p) => p.userPct === 20);

  return (
    <article
      className={cn(
        'flex flex-col justify-between',
        flat ? '' : 'ledger-surface p-6',
      )}
      data-testid="pareto-concentration-card"
    >
      <div>
        <div>
          <h3 className="text-lead font-semibold text-ink">
            How concentrated spend is across people
          </h3>
          <p className="mt-0.5 text-small text-muted">
            Shows whether spend is spread evenly across teams or driven by a small group of heavy users.
          </p>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 border-y border-line py-3.5 sm:grid-cols-3">
          <div>
            <p className="text-small text-mid">Top 10% of active people</p>
            <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
              {formatPercent(concentration.top10PctSpendShare)}
            </p>
            <p className="text-small text-muted tabular-nums">
              {concentration.top10PctUserCount} of {concentration.activeUsersCount} active
            </p>
          </div>
          <div>
            <p className="text-small text-mid">Top 20% of active people</p>
            <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
              {formatPercent(concentration.top20PctSpendShare)}
            </p>
            <p className="text-small text-muted tabular-nums">
              {concentration.top20PctUserCount}{' '}
              {concentration.top20PctUserCount === 1 ? 'person' : 'people'}
            </p>
          </div>
          <div>
            <p className="text-small text-mid">Median and 90th percentile</p>
            <p
              title={
                formatUsdSubtitle(concentration.medianUserSpendUsd, 0)
                  ? `Median ${formatUsdSubtitle(concentration.medianUserSpendUsd, 0)} / 90th percentile ${formatUsdSubtitle(concentration.p90UserSpendUsd, 0)}`
                  : undefined
              }
              className="mt-0.5 font-mono-tabular text-title font-semibold text-ink"
            >
              {fmtWhole(concentration.medianUserSpendUsd)} /{' '}
              {fmtWhole(concentration.p90UserSpendUsd)}
            </p>
            <p className="text-small text-muted tabular-nums">
              {concentration.outlierUsersCount}{' '}
              {concentration.outlierUsersCount === 1 ? 'heavy outlier' : 'heavy outliers'} (
              {fmtWhole(concentration.outlierThresholdUsd)}+)
            </p>
          </div>
        </div>

        <div className="mt-4 flex items-stretch gap-3">
          <div
            aria-hidden="true"
            className="flex w-10 shrink-0 flex-col justify-between py-1 text-right font-mono-tabular text-caption text-muted"
          >
            <span>100%</span>
            <span>50%</span>
            <span>0%</span>
          </div>
          <div className="min-w-0 flex-1">
            <svg
              role="img"
              aria-label={`Spend concentration curve: top 10 percent of active people account for ${formatPercent(concentration.top10PctSpendShare)} of spend`}
              viewBox={`0 0 ${w} ${h}`}
              preserveAspectRatio="none"
              className="block h-[140px] w-full overflow-visible"
            >
              <defs>
                <linearGradient id="pareto-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="var(--blue-4)" stopOpacity="0.18" />
                  <stop offset="1" stopColor="var(--blue-4)" stopOpacity="0.02" />
                </linearGradient>
              </defs>
              {[0, 50, 100].map((v) => (
                <line
                  key={v}
                  x1={0}
                  x2={w}
                  y1={toY(v)}
                  y2={toY(v)}
                  stroke="var(--line)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {/* Equal-distribution reference diagonal */}
              <line
                x1={toX(0)}
                y1={toY(0)}
                x2={toX(100)}
                y2={toY(100)}
                stroke="var(--previous)"
                strokeWidth="1.25"
                strokeDasharray="4 4"
                vectorEffect="non-scaling-stroke"
              />
              {areaPath ? <path d={areaPath} fill="url(#pareto-fill)" /> : null}
              {curvePath ? (
                <path
                  d={curvePath}
                  fill="none"
                  stroke="var(--blue-4)"
                  strokeWidth="2"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
              {p20 ? (
                <line
                  x1={toX(20)}
                  y1={toY(0)}
                  x2={toX(20)}
                  y2={toY(p20.spendPct)}
                  stroke="var(--blue-3)"
                  strokeDasharray="2 2"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
            <div className="mt-1.5 flex justify-between font-mono-tabular text-caption text-muted">
              <span>0%</span>
              <span>20%</span>
              <span>50%</span>
              <span>100% of people</span>
            </div>
          </div>
        </div>
      </div>

      <p className="mt-3 text-small text-muted">
        Dashed line shows equal spend per person. A steeper curve means more spend sits with the heaviest users.
      </p>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 3. UnitEconomicsTrendPanel — $/1M Tokens, Cache Hit %, Reasoning %, $/Person-Day
// ---------------------------------------------------------------------------

type UnitMetric = 'usd_per_1m' | 'cache_hit' | 'thinking_share' | 'usd_per_dev';

export function UnitEconomicsTrendPanel({
  daily,
  cacheTargetPct = 70,
  displayCurrency,
  exchangeRateToUsd,
  flat = false,
}: {
  daily: UnitEconomicsDailyPoint[];
  cacheTargetPct?: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  flat?: boolean;
}) {
  const [metric, setMetric] = useState<UnitMetric>('usd_per_1m');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const currencyLabel =
    displayCurrency && displayCurrency !== 'USD' ? displayCurrency : 'Cost';
  const fmtMoney = (usd: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
    });

  const chartW = 1200;
  const chartH = 140;
  const padTop = 14;
  const padBottom = 10;
  const usableH = chartH - padTop - padBottom;

  const values = useMemo(
    () =>
      daily.map((d) =>
        metric === 'usd_per_1m'
          ? d.usdPer1mTokens
          : metric === 'cache_hit'
            ? d.cacheHitRatePct
            : metric === 'thinking_share'
              ? d.thinkingCostSharePct
              : d.usdPerActiveDev,
      ),
    [daily, metric],
  );

  const maxVal =
    metric === 'cache_hit' || metric === 'thinking_share'
      ? 100
      : Math.max(0.5, ...values) * 1.15;

  const yOf = (v: number) =>
    padTop + usableH - (Math.max(0, v) / Math.max(maxVal, 1e-6)) * usableH;

  const linePath = useMemo(() => {
    if (values.length === 0) return '';
    if (values.length === 1) return `M0 ${yOf(values[0]).toFixed(1)} H${chartW}`;
    const step = chartW / (values.length - 1);
    return values.reduce((d, v, i) => {
      const x = i * step;
      const y = yOf(v);
      if (i === 0) return `M${x.toFixed(1)} ${y.toFixed(1)}`;
      const px = (i - 1) * step;
      const py = yOf(values[i - 1]);
      const midX = (px + x) / 2;
      return `${d} C${midX.toFixed(1)} ${py.toFixed(1)} ${midX.toFixed(1)} ${y.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }, '');
  }, [values, maxVal]);

  const activePoint = hoverIdx !== null ? daily[hoverIdx] : null;
  const activeX =
    hoverIdx !== null && daily.length > 1 ? (hoverIdx / (daily.length - 1)) * chartW : chartW;
  const activeY =
    hoverIdx !== null ? yOf(values[hoverIdx] ?? 0) : yOf(values[values.length - 1] ?? 0);

  const axisTicks = useMemo(() => {
    if (daily.length <= 6) return daily.map((d) => formatShortDate(d.date));
    const out: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.round((i * (daily.length - 1)) / 5);
      out.push(formatShortDate(daily[idx].date));
    }
    return out;
  }, [daily]);

  const latestVal = values[values.length - 1] ?? 0;
  const formatMetricVal = (v: number) =>
    metric === 'cache_hit' || metric === 'thinking_share'
      ? `${v.toFixed(1)}%`
      : fmtMoney(v);

  return (
    <article
      className={cn(flat ? '' : 'ledger-surface p-6')}
      data-testid="unit-economics-trend"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-lead font-semibold text-ink">
              Daily efficiency trend
            </h3>
            <div
              role="tablist"
              aria-label="Efficiency metric"
              className="inline-flex flex-wrap rounded-lg border border-line bg-well p-0.5 text-small"
            >
              {(
                [
                  ['usd_per_1m', 'Rate per 1M tokens'],
                  ['cache_hit', 'Cache hit %'],
                  ['thinking_share', 'Reasoning %'],
                  ['usd_per_dev', `${currencyLabel} per active person`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={metric === id}
                  onClick={() => setMetric(id)}
                  className={cn(
                    'rounded-md px-2.5 py-1 font-medium transition-colors',
                    metric === id
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <p className="mt-1 text-small text-muted">
            {metric === 'usd_per_1m'
              ? 'Average cost per million tokens across all models. Drops as caching and lighter models take over.'
              : metric === 'cache_hit'
                ? `Daily prompt cache read share compared with the ${cacheTargetPct}% target.`
                : metric === 'thinking_share'
                  ? 'Share of output spend going to hidden reasoning tokens.'
                  : 'Daily spend divided by active people on that day.'}
          </p>
        </div>

        <div className="text-right">
          <p className="font-mono-tabular text-title font-semibold text-ink">
            {formatMetricVal(latestVal)}
          </p>
          <p className="text-small text-muted">Latest day</p>
        </div>
      </div>

      <div
        className="relative mt-4"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          if (daily.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)));
          setHoverIdx(Math.round(ratio * (daily.length - 1)));
        }}
      >
        <svg
          role="img"
          aria-label="Daily efficiency trend chart"
          viewBox={`0 0 ${chartW} ${chartH}`}
          preserveAspectRatio="none"
          className="block h-[140px] w-full overflow-visible"
        >
          <defs>
            <linearGradient id="unit-econ-fade" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--blue-4)" stopOpacity="0.14" />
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
          {metric === 'cache_hit' ? (
            <line
              x1="0"
              x2={chartW}
              y1={yOf(cacheTargetPct)}
              y2={yOf(cacheTargetPct)}
              stroke="var(--positive)"
              strokeOpacity="0.65"
              strokeWidth="1.25"
              strokeDasharray="4 4"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {linePath ? (
            <>
              <path d={`${linePath} V${chartH} H0 Z`} fill="url(#unit-econ-fade)" />
              <path
                d={linePath}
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
              strokeDasharray="3 3"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>

        <span
          style={{
            left: `${(activeX / chartW) * 100}%`,
            top: `${(activeY / chartH) * 140}px`,
          }}
          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-2.5 rounded-full bg-blue-4 ring-2 ring-card"
        />

        {activePoint && hoverIdx !== null ? (
          <div
            style={{ left: `${Math.min(82, Math.max(12, (activeX / chartW) * 100))}%` }}
            className="pointer-events-none absolute top-0 z-20 -translate-x-1/2 rounded-xl border border-line bg-card px-3 py-2 text-caption shadow-[var(--shadow-popover)]"
          >
            <p className="font-semibold text-ink">{formatShortDate(activePoint.date)}</p>
            <div className="mt-1 space-y-0.5 font-mono-tabular text-mid">
              <div className="flex justify-between gap-4">
                <span>Per 1M tokens</span>
                <strong className="text-ink">{fmtMoney(activePoint.usdPer1mTokens)}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span>Cache hit</span>
                <span>{activePoint.cacheHitRatePct.toFixed(1)}%</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Reasoning share</span>
                <span>{activePoint.thinkingCostSharePct.toFixed(1)}%</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Per active person</span>
                <span>
                  {fmtMoney(activePoint.usdPerActiveDev)} ({activePoint.activeUsers})
                </span>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 flex justify-between text-caption text-muted">
        {axisTicks.map((d, i) => (
          <span key={`${d}-${i}`}>{d}</span>
        ))}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 4. WhatIfImpactChart — Before/After Monthly Pace & Savings Composition
// ---------------------------------------------------------------------------

export function WhatIfImpactChart({
  result,
  displayCurrency,
  exchangeRateToUsd,
}: {
  result: WhatIfScenarioResult;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}) {
  const fmtMoney = (usd: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals: Math.abs(usd) >= 100 || usd === 0 ? 0 : 2,
    });
  const maxUsd = Math.max(1, result.baselineMonthlyUsd);
  const simPct = Math.min(100, Math.round((result.simulatedMonthlyUsd / maxUsd) * 100));

  const levers = [
    { label: 'Lighter model routing', usd: result.savingsByLever.modelRoutingUsd, fill: 'bg-blue-5' },
    { label: 'Higher cache hit rate', usd: result.savingsByLever.promptCacheUsd, fill: 'bg-blue-4' },
    { label: 'Lower reasoning effort', usd: result.savingsByLever.thinkingDisciplineUsd, fill: 'bg-blue-3' },
    { label: 'Monthly cap per person', usd: result.savingsByLever.userCapUsd, fill: 'bg-blue-2' },
  ];
  const totalLeverUsd = levers.reduce((s, l) => s + l.usd, 0);

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-3 text-body">
            <span className="text-mid">Current monthly pace</span>
            <span
              title={formatUsdSubtitle(result.baselineMonthlyUsd, 2) ?? undefined}
              className="font-mono-tabular font-semibold text-ink"
            >
              {fmtMoney(result.baselineMonthlyUsd)} / month
            </span>
          </div>
          <div className="h-5 w-full overflow-hidden rounded-md bg-well">
            <div className="h-full w-full rounded-md bg-previous/80" />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between gap-3 text-body">
            <span className="font-medium text-ink">Projected monthly pace</span>
            <span
              title={formatUsdSubtitle(result.simulatedMonthlyUsd, 2) ?? undefined}
              className="font-mono-tabular font-semibold text-plot"
            >
              {fmtMoney(result.simulatedMonthlyUsd)} / month
              {result.savingsPct > 0 ? (
                <span className="ml-2 text-small text-positive">
                  -{result.savingsPct.toFixed(1)}%
                </span>
              ) : null}
            </span>
          </div>
          <div className="h-5 w-full overflow-hidden rounded-md bg-well">
            <div
              style={{ width: `${Math.max(result.simulatedMonthlyUsd > 0 ? 3 : 0, simPct)}%` }}
              className="h-full rounded-md bg-blue-4 transition-all duration-150"
            />
          </div>
        </div>
      </div>

      {/* Savings Composition by Lever */}
      <div className="border-t border-line pt-4">
        <div className="flex items-baseline justify-between gap-3 text-body">
          <span className="font-medium text-mid">Where the savings come from</span>
          <span
            title={formatUsdSubtitle(result.monthlySavingsUsd, 2) ?? undefined}
            className="font-mono-tabular font-semibold text-positive"
          >
            {fmtMoney(result.monthlySavingsUsd)} / month
          </span>
        </div>

        <div className="mt-2.5 flex h-3 w-full gap-1">
          {totalLeverUsd > 0 ? (
            levers
              .filter((l) => l.usd > 0)
              .map((l) => (
                <span
                  key={l.label}
                  title={`${l.label}: ${fmtMoney(l.usd)} / month`}
                  style={{ flexGrow: Math.max((l.usd / totalLeverUsd) * 100, 4) }}
                  className={cn('rounded-sm', l.fill)}
                />
              ))
          ) : (
            <span className="flex-1 rounded-sm bg-well" />
          )}
        </div>

        <dl className="mt-3 divide-y divide-line">
          {levers.map((l) => (
            <div key={l.label} className="flex items-baseline justify-between gap-4 py-2 text-body">
              <dt className="flex items-center gap-2 text-mid">
                <span aria-hidden="true" className={cn('size-2.5 shrink-0 rounded-[2px]', l.fill)} />
                <span>{l.label}</span>
              </dt>
              <dd
                title={formatUsdSubtitle(l.usd, 2) ?? undefined}
                className="font-mono-tabular font-semibold text-ink"
              >
                {fmtMoney(l.usd)}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
