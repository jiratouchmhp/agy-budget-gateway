import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type {
  DeveloperCoachingSummary,
  TokenUsageAnalyticsResponse,
} from '@agy/shared';
import type { PortalCopy, PortalLocale } from '../../i18n/portalCopy';
import { formatPercent, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { EmptyNote, Section } from '../ui/Page';

export interface MySpendChartsProps {
  coaching: DeveloperCoachingSummary | undefined;
  usage: TokenUsageAnalyticsResponse | null;
  allowedModels: Array<{ modelId: string; displayName: string }>;
  tpmLimit: number | null;
  rpmLimit: number | null;
  maxParallel: number | null;
  isUsd: boolean;
  locale: PortalLocale;
  copy: PortalCopy;
  fmtMoney: (usd: number | null | undefined, decimals?: number) => string;
}

function formatAxisDate(dateKey: string, locale: PortalLocale): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(d);
}

function localizeTip(
  tip: DeveloperCoachingSummary['tips'][number],
  coaching: DeveloperCoachingSummary,
  locale: PortalLocale,
  tp: PortalCopy['portal'],
): { title: string; detail: string } {
  const topModel = coaching.topModels[0];
  switch (tip.id) {
    case 'tip-cache-below-team':
      return {
        title: tp.tipCacheBelowTeamTitle
          .replace('{personal}', coaching.personalCacheHitRatePct.toFixed(0))
          .replace('{team}', (coaching.teamAvgCacheHitPct ?? 0).toFixed(0)),
        detail: tp.tipCacheBelowTeamDetail,
      };
    case 'tip-cache-low':
      return {
        title: tp.tipCacheLowTitle.replace('{personal}', coaching.personalCacheHitRatePct.toFixed(0)),
        detail: tp.tipCacheLowDetail,
      };
    case 'tip-thinking-high':
      return {
        title: tp.tipThinkingHighTitle.replace('{pct}', coaching.thinkingCostSharePct.toFixed(0)),
        detail: tp.tipThinkingHighDetail,
      };
    case 'tip-long-context':
      return {
        title: tp.tipLongContextTitle
          .replace('{count}', String(coaching.longContextRequests))
          .replace(
            '{label}',
            coaching.longContextRequests === 1 ? tp.dayTooltipRequest : tp.dayTooltipRequests,
          ),
        detail: tp.tipLongContextDetail,
      };
    case 'tip-frontier-heavy':
      if (topModel) {
        return {
          title: tp.tipFrontierHeavyTitle
            .replace('{model}', topModel.displayName)
            .replace('{spendPct}', topModel.spendSharePct.toFixed(0)),
          detail: tp.tipFrontierHeavyDetail
            .replace('{reqPct}', topModel.requestSharePct.toFixed(0))
            .replace('{model}', topModel.displayName),
        };
      }
      return locale === 'en' ? { title: tip.title, detail: tip.detail } : { title: tip.title, detail: tip.detail };
    default:
      return { title: tip.title, detail: tip.detail };
  }
}

export function MySpendCharts({
  coaching,
  usage,
  allowedModels,
  tpmLimit,
  rpmLimit,
  maxParallel,
  isUsd,
  locale,
  copy,
  fmtMoney,
}: MySpendChartsProps) {
  const tp = copy.portal;
  const chartWrapRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(520);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = chartWrapRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.floor(el.getBoundingClientRect().width);
      if (next > 0) setChartWidth(next);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const bars = coaching?.dailyBurn14d ?? [];
  const hasAnyDailySpend = bars.some((b) => b.spendUsd > 0);
  const maxDayUsd = Math.max(0.01, ...bars.map((b) => b.spendUsd));

  const chartHeight = 186;
  const padTop = 18;
  const padBottom = 28;
  const padLeft = 4;
  const padRight = 4;
  const plotW = Math.max(120, chartWidth - padLeft - padRight);
  const plotH = Math.max(80, chartHeight - padTop - padBottom);
  const baselineY = padTop + plotH;

  const slotW = bars.length > 0 ? plotW / bars.length : plotW;
  const barW = Math.max(6, Math.min(34, slotW - 6));

  const tickIndices = useMemo(() => {
    if (bars.length === 0) return [];
    const last = bars.length - 1;
    const candidates = chartWidth < 380 ? [0, last] : [0, Math.floor(last / 2), last];
    const out: number[] = [];
    for (const idx of candidates) {
      if (idx < 0 || idx > last || out.includes(idx)) continue;
      out.push(idx);
    }
    return out;
  }, [bars.length, chartWidth]);

  const activeDay = activeIdx !== null ? bars[activeIdx] ?? null : null;

  function handleChartKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (bars.length === 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setActiveIdx((prev) => (prev === null ? bars.length - 1 : Math.min(bars.length - 1, prev + 1)));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setActiveIdx((prev) => (prev === null ? Math.max(0, bars.length - 2) : Math.max(0, prev - 1)));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIdx(bars.length - 1);
    } else if (e.key === 'Escape') {
      setActiveIdx(null);
    }
  }

  const summary = usage?.summary;
  const totalTokens = summary?.totalTokens ?? 0;
  const totalUsd = summary?.totalUsd ?? 0;
  const denom = totalUsd > 0 ? totalUsd : totalTokens > 0 ? totalTokens : 1;
  const mixPct = (usdVal: number, tokVal: number) =>
    totalUsd > 0 ? (usdVal / denom) * 100 : totalTokens > 0 ? (tokVal / denom) * 100 : 0;
  const uncachedPct = mixPct(summary?.inputCostUsd ?? 0, summary?.uncachedInputTokens ?? 0);
  const outputPct = mixPct(summary?.outputCostUsd ?? 0, summary?.outputTokens ?? 0);
  const thinkingPct = mixPct(summary?.thinkingCostUsd ?? 0, summary?.thinkingTokens ?? 0);
  const cachedPct = mixPct(summary?.cachedInputCostUsd ?? 0, summary?.cachedInputTokens ?? 0);

  const topModels = coaching?.topModels ?? [];
  const tips = (coaching?.tips ?? []).slice(0, 2);
  const velocityParts = [
    tpmLimit !== null ? `${formatTokens(tpmLimit)} ${tp.velocityTokPerMin}` : null,
    rpmLimit !== null ? `${rpmLimit} ${tp.velocityReqPerMin}` : null,
    maxParallel !== null ? `${maxParallel} ${tp.velocityConcurrent}` : null,
  ].filter(Boolean);

  return (
    <div className="space-y-6" data-testid="portal-cost-coaching">
      <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-12">
        {/* Left: Spend by day (14-day responsive blue bar chart) */}
        <Section
          title={tp.spendByDayTitle}
          hint={
            coaching ? (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span>
                  {tp.monthEndLikelyLabel}{' '}
                  <strong
                    title={formatUsdSubtitle(coaching.projectedEomUsd, 2) ?? undefined}
                    className="font-mono-tabular font-semibold text-ink"
                  >
                    {fmtMoney(coaching.projectedEomUsd, coaching.projectedEomUsd >= 100 ? 0 : 2)}
                  </strong>
                </span>
                {coaching.projectedCrossingDate ? (
                  <span className="font-medium text-status-alert">
                    {coaching.projectedCrossingKind === 'hard_stop'
                      ? `${tp.reachesCapAround} ${formatAxisDate(coaching.projectedCrossingDate, locale)}`
                      : `${tp.cheaperModelsAround} ${formatAxisDate(coaching.projectedCrossingDate, locale)}`}
                  </span>
                ) : null}
                <span className="font-mono-tabular">
                  {tp.cacheHitLabel} {formatPercent(coaching.personalCacheHitRatePct, 0)}
                  {coaching.teamAvgCacheHitPct !== null
                    ? ` (${tp.teamAvgShort} ${formatPercent(coaching.teamAvgCacheHitPct, 0)})`
                    : ''}
                </span>
              </span>
            ) : (
              tp.spendByDaySubtitle
            )
          }
          className="min-w-0 lg:col-span-7"
        >
          <div ref={chartWrapRef} className="w-full min-w-0">
            {bars.length === 0 || !hasAnyDailySpend ? (
              <div className="border-y border-line py-6 text-small text-muted">
                {tp.noDailySpendYet}
              </div>
            ) : (
              <div
                tabIndex={0}
                role="region"
                aria-label={tp.spendByDayTitle}
                onKeyDown={handleChartKeyDown}
                onBlur={() => setActiveIdx(null)}
                className="rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <div
                  aria-live="polite"
                  className="mb-1 flex min-h-5 flex-wrap items-baseline justify-between gap-2 text-small text-mid"
                >
                  {activeDay ? (
                    <>
                      <span className="font-medium text-ink">
                        {formatAxisDate(activeDay.date, locale)}
                      </span>
                      <span className="font-mono-tabular">
                        <strong className="font-semibold text-ink">
                          {fmtMoney(activeDay.spendUsd, isUsd ? 2 : undefined)}
                        </strong>{' '}
                        · {activeDay.requests}{' '}
                        {activeDay.requests === 1 ? tp.dayTooltipRequest : tp.dayTooltipRequests}
                      </span>
                    </>
                  ) : (
                    <span className="font-mono-tabular text-caption text-muted">
                      {fmtMoney(maxDayUsd, maxDayUsd >= 100 ? 0 : 2)} · {tp.peakDayLabel}
                    </span>
                  )}
                </div>

                <svg
                  width={chartWidth}
                  height={chartHeight}
                  className="block overflow-visible select-none"
                  onMouseLeave={() => setActiveIdx(null)}
                >
                  <line
                    x1={padLeft}
                    y1={baselineY}
                    x2={padLeft + plotW}
                    y2={baselineY}
                    stroke="var(--line)"
                    strokeWidth={1}
                  />
                  <line
                    x1={padLeft}
                    y1={padTop}
                    x2={padLeft + plotW}
                    y2={padTop}
                    stroke="var(--line)"
                    strokeWidth={1}
                    strokeDasharray="3 4"
                  />

                  {bars.map((bar, i) => {
                    const cx = padLeft + i * slotW + slotW / 2;
                    const h =
                      bar.spendUsd > 0 ? Math.max(4, Math.round((bar.spendUsd / maxDayUsd) * plotH)) : 2;
                    const y = baselineY - h;
                    const isActive = activeIdx === i;
                    return (
                      <g
                        key={bar.date}
                        onMouseEnter={() => setActiveIdx(i)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={padLeft + i * slotW}
                          y={padTop}
                          width={slotW}
                          height={plotH}
                          fill="transparent"
                        />
                        <rect
                          x={cx - barW / 2}
                          y={y}
                          width={barW}
                          height={h}
                          rx={3}
                          fill={
                            bar.spendUsd > 0
                              ? isActive
                                ? 'var(--blue-5)'
                                : 'var(--blue-4)'
                              : 'var(--line)'
                          }
                        />
                      </g>
                    );
                  })}

                  {tickIndices.map((idx, pos) => {
                    const x = padLeft + idx * slotW + slotW / 2;
                    const anchor =
                      pos === 0 ? 'start' : pos === tickIndices.length - 1 ? 'end' : 'middle';
                    const clampedX =
                      anchor === 'start'
                        ? padLeft
                        : anchor === 'end'
                          ? padLeft + plotW
                          : x;
                    return (
                      <text
                        key={bars[idx].date}
                        x={clampedX}
                        y={baselineY + 20}
                        textAnchor={anchor}
                        fontSize={12}
                        fill="var(--mid)"
                      >
                        {formatAxisDate(bars[idx].date, locale)}
                      </text>
                    );
                  })}
                </svg>

                <table className="sr-only">
                  <caption>{tp.spendByDayTitle}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{tp.colTime}</th>
                      <th scope="col">{tp.colCost}</th>
                      <th scope="col">{tp.requestsShort}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bars.map((b) => (
                      <tr key={b.date}>
                        <td>{formatAxisDate(b.date, locale)}</td>
                        <td>{fmtMoney(b.spendUsd, 2)}</td>
                        <td>{b.requests}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Section>

        {/* Right: Spend by model (horizontal blue bars) */}
        <Section
          title={tp.spendByModelTitle}
          hint={tp.spendByModelSubtitle}
          className="min-w-0 lg:col-span-5"
        >
          {topModels.length === 0 ? (
            <EmptyNote title={tp.spendByModelEmpty} />
          ) : (
            <ul className="space-y-3.5">
              {topModels.slice(0, 5).map((m, idx) => {
                const barWidth = Math.max(4, Math.min(100, Math.round(m.spendSharePct)));
                const shade =
                  idx === 0
                    ? 'bg-blue-5'
                    : idx === 1
                      ? 'bg-blue-4'
                      : idx === 2
                        ? 'bg-blue-3'
                        : 'bg-blue-2';
                return (
                  <li key={m.modelId} className="space-y-1.5">
                    <div className="flex items-baseline justify-between gap-3 text-body">
                      <span className="min-w-0 font-medium text-ink">{m.displayName}</span>
                      <span
                        title={formatUsdSubtitle(m.spendUsd, 3) ?? undefined}
                        className="shrink-0 font-mono-tabular font-semibold text-ink"
                      >
                        {fmtMoney(m.spendUsd, m.spendUsd >= 100 ? 0 : 2)}
                        <span className="ml-2 font-normal text-muted">
                          {m.spendSharePct.toFixed(0)}%
                        </span>
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
                      <div style={{ width: `${barWidth}%` }} className={`h-full rounded-full ${shade}`} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Compact token breakdown bar */}
          <div
            data-testid="portal-token-breakdown"
            className="mt-5 space-y-2 border-t border-line pt-4"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-small">
              <span className="font-medium text-mid">{tp.tokenMixLabel}</span>
              <span className="font-mono-tabular text-caption text-muted">
                {formatTokens(totalTokens)} {tp.tokenUnit}
                {(summary?.cacheSavingsUsd ?? 0) > 0
                  ? ` · ${tp.tokenSavedPrefix} ${fmtMoney(summary?.cacheSavingsUsd ?? 0, 2)}`
                  : ''}
              </span>
            </div>

            <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-well">
              {totalTokens > 0 ? (
                <>
                  {uncachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, uncachedPct) }}
                      className="h-full bg-blue-5"
                      title={`${tp.tokenUncachedInput}: ${formatTokens(summary?.uncachedInputTokens ?? 0)}`}
                    />
                  ) : null}
                  {outputPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, outputPct) }}
                      className="h-full bg-blue-4"
                      title={`${tp.tokenOutput}: ${formatTokens(summary?.outputTokens ?? 0)}`}
                    />
                  ) : null}
                  {thinkingPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, thinkingPct) }}
                      className="h-full bg-blue-3"
                      title={`${tp.tokenReasoning}: ${formatTokens(summary?.thinkingTokens ?? 0)}`}
                    />
                  ) : null}
                  {cachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, cachedPct) }}
                      className="h-full bg-blue-2"
                      title={`${tp.tokenCachedInput}: ${formatTokens(summary?.cachedInputTokens ?? 0)}`}
                    />
                  ) : null}
                </>
              ) : null}
            </div>

            <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-mid">
              <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                <span className="size-2 rounded-xs bg-blue-5" aria-hidden="true" />
                {tp.tokenUncachedInput} {formatTokens(summary?.uncachedInputTokens ?? 0)}
              </span>
              <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                <span className="size-2 rounded-xs bg-blue-4" aria-hidden="true" />
                {tp.tokenOutput} {formatTokens(summary?.outputTokens ?? 0)}
              </span>
              {(summary?.thinkingTokens ?? 0) > 0 ? (
                <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                  <span className="size-2 rounded-xs bg-blue-3" aria-hidden="true" />
                  {tp.tokenReasoning} {formatTokens(summary?.thinkingTokens ?? 0)}
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1.5 font-mono-tabular">
                <span className="size-2 rounded-xs bg-blue-2" aria-hidden="true" />
                {tp.tokenCachedInput} {formatTokens(summary?.cachedInputTokens ?? 0)}
              </span>
            </div>

            {velocityParts.length > 0 ? (
              <p className="font-mono-tabular text-caption text-muted">
                {velocityParts.join(' · ')}
              </p>
            ) : null}
          </div>
        </Section>
      </div>

      {/* Compact coaching tips + allowed models line */}
      {tips.length > 0 || allowedModels.length > 0 ? (
        <div className="space-y-3 border-t border-line pt-4">
          {tips.length > 0 && coaching ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {tips.map((tip) => {
                const localized = localizeTip(tip, coaching, locale, tp);
                return (
                  <div
                    key={tip.id}
                    className={`border-l-2 pl-3.5 text-small ${
                      tip.severity === 'warning' ? 'border-status-alert' : 'border-blue-3'
                    }`}
                  >
                    <p className="font-medium text-ink">{localized.title}</p>
                    <p className="mt-0.5 text-small text-mid">{localized.detail}</p>
                  </div>
                );
              })}
            </div>
          ) : null}

          {allowedModels.length > 0 ? (
            <p className="text-small text-mid">
              <span className="font-medium text-ink">{tp.allowedModelsLabel}:</span>{' '}
              {allowedModels.map((m) => m.displayName).join(', ')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
