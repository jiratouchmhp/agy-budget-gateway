/**
 * Pocket Studio FinOps visualizations for AI Coding Tools:
 *  - ModelEfficiencyMatrixChart (% Spend vs % Requests, effective $/1M tok, thinking & cache health)
 *  - ParetoConcentrationCard (Lorenz/Pareto curve + Top 10%/20% concentration + Gini)
 *  - UnitEconomicsTrendPanel (daily $/1M tok, cache hit %, thinking share %, $/active dev-day)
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
import { ModelVendorIcon } from '../icons/BrandIcons';

// ---------------------------------------------------------------------------
// 1. ModelEfficiencyMatrixChart — Cost Share vs Request Volume Pareto
// ---------------------------------------------------------------------------

export function ModelEfficiencyMatrixChart({
  models,
  displayCurrency,
  exchangeRateToUsd,
}: {
  models: ModelEfficiencyRow[];
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}) {
  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });
  return (
    <article
      className="ledger-surface flex flex-col justify-between p-6"
      data-testid="model-efficiency-matrix"
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
              Model cost vs. request volume
            </h2>
            <p className="mt-0.5 text-[12px] text-muted">
              Contrasts share of PAYG spend against share of requests to expose frontier over-provisioning.
            </p>
          </div>
          <div className="flex items-center gap-3 text-[11.5px] text-mid">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-[2px] bg-blue-5" />
              Spend %
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-[2px] bg-blue-2" />
              Requests %
            </span>
          </div>
        </div>

        {models.length === 0 ? (
          <p className="py-12 text-center text-[13px] text-muted">
            No model activity in selected window.
          </p>
        ) : (
          <div className="mt-5 space-y-4">
            {models.slice(0, 7).map((m) => {
              const highSkew = m.spendToVolumeRatio >= 2.0 && m.spendSharePct >= 20;
              return (
                <div key={m.modelId} className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                    <span className="flex min-w-0 items-center gap-2">
                      <ModelVendorIcon provider={m.provider} size={15} />
                      <span className="truncate font-semibold text-ink">{m.displayName}</span>
                      {highSkew ? (
                        <span className="rounded bg-status-alert-bg px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-status-alert">
                          {m.spendToVolumeRatio.toFixed(1)}× cost/vol
                        </span>
                      ) : null}
                    </span>
                    <span className="font-mono-tabular text-[12px] text-mid">
                      <strong
                        title={formatUsdSubtitle(m.totalUsd, 2) ?? undefined}
                        className="text-ink"
                      >
                        {fmtMoney(m.totalUsd)}
                      </strong>{' '}
                      · {fmtMoney(m.effectiveUsdPer1mTokens)}/1M tok ·{' '}
                      {m.cacheHitRatePct.toFixed(0)}% cache
                    </span>
                  </div>

                  {/* Dual aligned horizontal bars: Spend % vs Request % */}
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-well">
                        <div
                          style={{ width: `${Math.min(100, Math.max(m.spendSharePct > 0 ? 2 : 0, m.spendSharePct))}%` }}
                          className="h-full rounded-full bg-blue-5 hatch"
                        />
                      </div>
                      <span className="w-11 text-right font-mono-tabular text-[11px] font-medium text-ink">
                        {m.spendSharePct.toFixed(0)}%
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                        <div
                          style={{ width: `${Math.min(100, Math.max(m.requestSharePct > 0 ? 2 : 0, m.requestSharePct))}%` }}
                          className="h-full rounded-full bg-blue-2"
                        />
                      </div>
                      <span className="w-11 text-right font-mono-tabular text-[11px] text-muted">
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
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-[11.5px] text-muted tabular-nums">
          <span>
            Showing top {Math.min(models.length, 7)} of {models.length} active models
          </span>
          <span>
            Highest thinking ratio:{' '}
            <strong className="text-ink">
              {[...models].sort((a, b) => b.thinkingCostSharePct - a.thinkingCostSharePct)[0]?.displayName ?? '—'}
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
}: {
  concentration: SpendConcentrationSummary;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}) {
  const fmtWhole = (usd: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals: 0,
    });
  const w = 420;
  const h = 148;
  const padL = 28;
  const padR = 12;
  const padT = 10;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const toX = (pct: number) => padL + (pct / 100) * plotW;
  const toY = (pct: number) => padT + plotH - (pct / 100) * plotH;

  const curvePath = useMemo(() => {
    const pts = concentration.paretoCurve;
    if (pts.length < 2) return '';
    return pts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'}${toX(p.userPct).toFixed(1)} ${toY(p.spendPct).toFixed(1)}`)
      .join(' ');
  }, [concentration.paretoCurve]);

  const areaPath = curvePath
    ? `${curvePath} L${toX(100).toFixed(1)} ${toY(0).toFixed(1)} L${toX(0).toFixed(1)} ${toY(0).toFixed(1)} Z`
    : '';

  const p20 = concentration.paretoCurve.find((p) => p.userPct === 20);

  return (
    <article
      className="ledger-surface flex flex-col justify-between p-6"
      data-testid="pareto-concentration-card"
    >
      <div>
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
              Spend concentration (Pareto)
            </h2>
            <p className="mt-0.5 text-[12px] text-muted">
              Distinguishes broad team adoption from heavy power-user or loop concentration.
            </p>
          </div>
          <span className="rounded-md bg-well px-2 py-0.5 font-mono-tabular text-[11.5px] font-medium text-mid">
            Gini {concentration.giniCoefficient.toFixed(2)}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-line bg-paper p-3">
            <span className="text-[11px] font-medium text-muted">Top 10% devs</span>
            <p className="mt-1 font-mono-tabular text-[18px] font-bold text-ink">
              {formatPercent(concentration.top10PctSpendShare)}
            </p>
            <span className="text-[11px] text-muted tabular-nums">
              {concentration.top10PctUserCount} of {concentration.activeUsersCount} active
            </span>
          </div>
          <div className="rounded-lg border border-line bg-paper p-3">
            <span className="text-[11px] font-medium text-muted">Top 20% devs</span>
            <p className="mt-1 font-mono-tabular text-[18px] font-bold text-ink">
              {formatPercent(concentration.top20PctSpendShare)}
            </p>
            <span className="text-[11px] text-muted tabular-nums">
              {concentration.top20PctUserCount} engineer{concentration.top20PctUserCount === 1 ? '' : 's'}
            </span>
          </div>
          <div className="rounded-lg border border-line bg-paper p-3">
            <span className="text-[11px] font-medium text-muted">Median / P90</span>
            <p
              title={
                formatUsdSubtitle(concentration.medianUserSpendUsd, 0)
                  ? `Median ${formatUsdSubtitle(concentration.medianUserSpendUsd, 0)} / P90 ${formatUsdSubtitle(concentration.p90UserSpendUsd, 0)}`
                  : undefined
              }
              className="mt-1 font-mono-tabular text-[15px] font-bold text-ink"
            >
              {fmtWhole(concentration.medianUserSpendUsd)} /{' '}
              {fmtWhole(concentration.p90UserSpendUsd)}
            </p>
            <span className="text-[11px] text-muted tabular-nums">
              {concentration.outlierUsersCount} outlier{concentration.outlierUsersCount === 1 ? '' : 's'} (≥{fmtWhole(concentration.outlierThresholdUsd)})
            </span>
          </div>
        </div>

        <div className="mt-4">
          <svg viewBox={`0 0 ${w} ${h}`} className="block h-[148px] w-full overflow-visible">
            <defs>
              <linearGradient id="pareto-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="var(--blue-4)" stopOpacity="0.2" />
                <stop offset="1" stopColor="var(--blue-4)" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            {[0, 50, 100].map((v) => (
              <g key={v}>
                <line
                  x1={padL}
                  x2={w - padR}
                  y1={toY(v)}
                  y2={toY(v)}
                  stroke="var(--line)"
                  strokeWidth="1"
                />
                <text
                  x={padL - 6}
                  y={toY(v) + 3}
                  textAnchor="end"
                  className="fill-muted text-[9.5px] font-mono-tabular"
                >
                  {v}%
                </text>
              </g>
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
            />
            {areaPath ? <path d={areaPath} fill="url(#pareto-fill)" /> : null}
            {curvePath ? (
              <path
                d={curvePath}
                fill="none"
                stroke="var(--blue-4)"
                strokeWidth="2"
                strokeLinejoin="round"
              />
            ) : null}
            {p20 ? (
              <>
                <line
                  x1={toX(20)}
                  y1={toY(0)}
                  x2={toX(20)}
                  y2={toY(p20.spendPct)}
                  stroke="var(--blue-3)"
                  strokeDasharray="2 2"
                />
                <circle
                  cx={toX(20)}
                  cy={toY(p20.spendPct)}
                  r="4"
                  fill="var(--blue-5)"
                  stroke="var(--card)"
                  strokeWidth="1.5"
                />
              </>
            ) : null}
            {[0, 20, 50, 100].map((pct) => (
              <text
                key={pct}
                x={toX(pct)}
                y={h - 4}
                textAnchor="middle"
                className="fill-muted text-[9.5px] font-mono-tabular"
              >
                {pct}%
              </text>
            ))}
          </svg>
        </div>
      </div>

      <p className="mt-2 border-t border-line pt-3 text-[11.5px] text-muted">
        Dashed line = equal spend per engineer. Steeper curve indicates heavier concentration in top users.
      </p>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 3. UnitEconomicsTrendPanel — $/1M Tokens, Cache Hit %, Thinking %, $/Dev-Day
// ---------------------------------------------------------------------------

type UnitMetric = 'usd_per_1m' | 'cache_hit' | 'thinking_share' | 'usd_per_dev';

export function UnitEconomicsTrendPanel({
  daily,
  cacheTargetPct = 70,
  displayCurrency,
  exchangeRateToUsd,
}: {
  daily: UnitEconomicsDailyPoint[];
  cacheTargetPct?: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}) {
  const [metric, setMetric] = useState<UnitMetric>('usd_per_1m');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const currencyLabel =
    displayCurrency && displayCurrency !== 'USD' ? displayCurrency : '$';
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

  const yOf = (v: number) => padTop + usableH - (Math.max(0, v) / Math.max(maxVal, 1e-6)) * usableH;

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
    if (daily.length <= 7) return daily.map((d) => formatShortDate(d.date));
    const out: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const idx = Math.round((i * (daily.length - 1)) / 6);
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
    <article className="ledger-surface p-6" data-testid="unit-economics-trend">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
              Unit economics over time
            </h2>
            <div
              role="tablist"
              aria-label="Unit economics metric"
              className="inline-flex flex-wrap rounded-lg bg-well p-0.5 text-[12px]"
            >
              {(
                [
                  ['usd_per_1m', `${currencyLabel}/1M Tokens`],
                  ['cache_hit', 'Cache Hit %'],
                  ['thinking_share', 'Thinking Share %'],
                  ['usd_per_dev', `${currencyLabel}/Active Dev-Day`],
                ] as const
              ).map(([id, label]) => (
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
          <p className="mt-1 text-[12.5px] text-mid">
            {metric === 'usd_per_1m'
              ? `Blended effective ${displayCurrency ?? 'USD'} per 1M tokens — drops as routing & prompt caching improve.`
              : metric === 'cache_hit'
                ? `Daily prompt cache read share vs. ${cacheTargetPct}% organization target.`
                : metric === 'thinking_share'
                  ? 'Share of output spend consumed by hidden reasoning tokens.'
                  : 'Daily PAYG spend divided by active engineers on that day.'}
          </p>
        </div>

        <div className="text-right">
          <p className="font-mono-tabular text-[24px] leading-8 font-bold text-ink">
            {formatMetricVal(latestVal)}
          </p>
          <p className="text-[11.5px] text-muted">Latest day</p>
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
          viewBox={`0 0 ${chartW} ${chartH}`}
          preserveAspectRatio="none"
          className="block h-[140px] w-full overflow-visible"
        >
          <defs>
            <linearGradient id="unit-econ-fade" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--blue-4)" stopOpacity="0.16" />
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
              strokeOpacity="0.55"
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
            className="pointer-events-none absolute top-0 z-20 -translate-x-1/2 rounded-xl border border-line bg-card px-3 py-2 text-[11.5px] shadow-[var(--shadow-popover)]"
          >
            <p className="font-semibold text-ink">{formatShortDate(activePoint.date)}</p>
            <div className="mt-1 space-y-0.5 font-mono-tabular text-mid">
              <div className="flex justify-between gap-4">
                <span>{currencyLabel}/1M Tokens</span>
                <strong className="text-ink">{fmtMoney(activePoint.usdPer1mTokens)}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span>Cache Hit</span>
                <span>{activePoint.cacheHitRatePct.toFixed(1)}%</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>Thinking Share</span>
                <span>{activePoint.thinkingCostSharePct.toFixed(1)}%</span>
              </div>
              <div className="flex justify-between gap-4">
                <span>{currencyLabel}/Active Dev</span>
                <span>
                  {fmtMoney(activePoint.usdPerActiveDev)} ({activePoint.activeUsers} devs)
                </span>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 flex justify-between text-[12px] text-mid">
        {axisTicks.map((d, i) => (
          <span key={`${d}-${i}`}>{d}</span>
        ))}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// 4. WhatIfImpactChart — Before/After Monthly Run-Rate & Savings Waterfall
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
    });
  const maxUsd = Math.max(1, result.baselineMonthlyUsd);
  const simPct = Math.min(100, Math.round((result.simulatedMonthlyUsd / maxUsd) * 100));

  const levers = [
    { label: 'Model routing shift', usd: result.savingsByLever.modelRoutingUsd, fill: 'bg-blue-5' },
    { label: 'Prompt cache lift', usd: result.savingsByLever.promptCacheUsd, fill: 'bg-blue-4' },
    { label: 'Thinking discipline', usd: result.savingsByLever.thinkingDisciplineUsd, fill: 'bg-blue-3' },
    { label: 'Per-user cap guardrail', usd: result.savingsByLever.userCapUsd, fill: 'bg-blue-2' },
  ];
  const totalLeverUsd = levers.reduce((s, l) => s + l.usd, 0);

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-[12.5px]">
            <span className="font-medium text-mid">Current monthly run-rate</span>
            <span
              title={formatUsdSubtitle(result.baselineMonthlyUsd, 2) ?? undefined}
              className="font-mono-tabular font-semibold text-ink"
            >
              {fmtMoney(result.baselineMonthlyUsd)} / mo
            </span>
          </div>
          <div className="h-6 w-full overflow-hidden rounded-lg bg-well">
            <div className="h-full w-full rounded-lg bg-previous/80" />
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-[12.5px]">
            <span className="font-medium text-ink">Simulated monthly run-rate</span>
            <span
              title={formatUsdSubtitle(result.simulatedMonthlyUsd, 2) ?? undefined}
              className="font-mono-tabular font-semibold text-plot"
            >
              {fmtMoney(result.simulatedMonthlyUsd)} / mo{' '}
              {result.savingsPct > 0 ? (
                <span className="ml-1 rounded bg-positive-soft px-1.5 py-0.5 text-[11px] text-positive">
                  -{result.savingsPct.toFixed(1)}%
                </span>
              ) : null}
            </span>
          </div>
          <div className="h-6 w-full overflow-hidden rounded-lg bg-well">
            <div
              style={{ width: `${Math.max(result.simulatedMonthlyUsd > 0 ? 3 : 0, simPct)}%` }}
              className="h-full rounded-lg bg-blue-4 hatch transition-all duration-150"
            />
          </div>
        </div>
      </div>

      {/* Savings Composition by Lever */}
      <div className="border-t border-line pt-4">
        <div className="flex items-center justify-between text-[12px] font-medium text-mid">
          <span>Monthly savings by lever</span>
          <span
            title={formatUsdSubtitle(result.monthlySavingsUsd, 2) ?? undefined}
            className="font-mono-tabular font-semibold text-positive"
          >
            +{fmtMoney(result.monthlySavingsUsd)} / mo
          </span>
        </div>

        <div className="mt-2.5 flex h-4 w-full gap-1">
          {totalLeverUsd > 0 ? (
            levers
              .filter((l) => l.usd > 0)
              .map((l) => (
                <span
                  key={l.label}
                  title={`${l.label}: ${fmtMoney(l.usd)}/mo`}
                  style={{ flexGrow: Math.max((l.usd / totalLeverUsd) * 100, 4) }}
                  className={cn('rounded-md hatch', l.fill)}
                />
              ))
          ) : (
            <span className="flex-1 rounded-md bg-well" />
          )}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2.5 text-[12px]">
          {levers.map((l) => (
            <div
              key={l.label}
              className="flex items-center justify-between rounded-lg border border-line bg-paper px-3 py-2"
            >
              <span className="flex items-center gap-1.5 text-mid">
                <span className={cn('size-2 rounded-[2px]', l.fill)} />
                <span>{l.label}</span>
              </span>
              <span
                title={formatUsdSubtitle(l.usd, 2) ?? undefined}
                className="font-mono-tabular font-semibold text-ink"
              >
                {fmtMoney(l.usd)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
