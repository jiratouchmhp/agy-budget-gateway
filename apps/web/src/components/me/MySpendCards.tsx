import { useState } from 'react';
import { ChartColumn, ChevronDown, Coins, Cpu } from 'lucide-react';
import {
  describeMyDays,
  describeMyModels,
  describeMyTokens,
  type DeveloperCoachingSummary,
  type TokenUsageAnalyticsResponse,
} from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { formatTokens } from '../../utils/format';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { ColumnChart, type ColumnChartDrawOptions } from '../viz/ColumnChart';
import { getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';

interface Words {
  copy: PortalCopy;
  format: MyFormat;
}

/** Builds the ColumnChart configuration for `MyDaysCard` (shared with chart geometry tests). */
export function buildMyDaysChartOptions({
  days,
  dailyLimitUsd = null,
  downgradePct = 90,
  copy,
  format,
}: Words & {
  days: DeveloperCoachingSummary['dailyBurn14d'];
  dailyLimitUsd?: number | null;
  downgradePct?: number;
}): ColumnChartDrawOptions {
  const tp = copy.portal;
  const dailyCap =
    typeof dailyLimitUsd === 'number' && Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0
      ? dailyLimitUsd
      : null;
  const downgradeThreshold =
    dailyCap !== null ? (dailyCap * Math.min(100, Math.max(1, downgradePct))) / 100 : null;

  return {
    track: true,
    x: days.map((d) => format.day(d.date)),
    series: [{ id: 'spend', label: tp.colCost, color: 'var(--viz-1)', values: days.map((d) => d.spendUsd) }],
    mutedIndexes: days.length > 0 ? [days.length - 1] : [],
    referenceLine:
      dailyCap !== null
        ? {
            value: dailyCap,
            label: fill(tp.dailyCapLineLabel, { cap: format.money(dailyCap) }),
            color: 'var(--hot-fill)',
          }
        : undefined,
    barColor:
      dailyCap !== null
        ? (_idx, value) => {
            if (value >= dailyCap) return 'var(--bad-fill)';
            if (downgradeThreshold !== null && value >= downgradeThreshold) return 'var(--warn-fill)';
            return 'var(--viz-1)';
          }
        : undefined,
    format: format.money,
  };
}

/** What each of the last 14 days cost, plotted against your daily allowance. Today is paler because it is not over. */
export function MyDaysCard({
  days,
  dailyLimitUsd = null,
  todaySpendUsd,
  downgradePct = 90,
  copy,
  format,
}: Words & {
  days: DeveloperCoachingSummary['dailyBurn14d'];
  dailyLimitUsd?: number | null;
  todaySpendUsd?: number;
  downgradePct?: number;
  /** Deprecated optional prop kept for backward compatibility; no longer displayed as a monthly-derived pace. */
  safeDailyPaceUsd?: number | null;
}) {
  const tp = copy.portal;
  const gc = getPortalDeepDiveCopy(format.locale).gauges;
  const used = days.some((d) => d.requests > 0 || d.spendUsd > 0);
  const dailyCap =
    typeof dailyLimitUsd === 'number' && Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0
      ? dailyLimitUsd
      : null;
  const downgradeThreshold =
    dailyCap !== null ? (dailyCap * Math.min(100, Math.max(1, downgradePct))) / 100 : null;
  const chartOpts = buildMyDaysChartOptions({ days, dailyLimitUsd, downgradePct, copy, format });

  const todaySpent = todaySpendUsd ?? days[days.length - 1]?.spendUsd ?? 0;
  const priorActive = days.slice(0, -1).filter((d) => d.spendUsd > 0);
  const activeDays = days.filter((d) => d.spendUsd > 0 || d.requests > 0);
  const avgBasis = priorActive.length > 0 ? priorActive : activeDays;
  const dailyAvgUsd =
    avgBasis.length > 0 ? avgBasis.reduce((sum, d) => sum + d.spendUsd, 0) / avgBasis.length : 0;
  const withinLimitCount =
    dailyCap !== null ? days.filter((d) => d.spendUsd <= dailyCap).length : activeDays.length;
  const leftTodayUsd = dailyCap !== null ? Math.max(0, dailyCap - todaySpent) : null;
  const peakDayUsd = days.length > 0 ? Math.max(...days.map((d) => d.spendUsd), 0) : 0;

  const stats = [
    {
      id: 'today',
      label: tp.daysStatToday,
      value:
        dailyCap !== null
          ? `${format.money(todaySpent)} / ${format.money(dailyCap)}`
          : format.money(todaySpent),
      tone:
        dailyCap !== null && todaySpent >= dailyCap
          ? 'text-bad'
          : downgradeThreshold !== null && todaySpent >= downgradeThreshold
            ? 'text-warn'
            : 'text-ink',
    },
    {
      id: 'left',
      label: dailyCap !== null ? gc.leftTodayLabel : gc.peakDayLabel,
      value:
        leftTodayUsd !== null
          ? format.money(leftTodayUsd)
          : format.money(peakDayUsd),
      tone:
        leftTodayUsd !== null && leftTodayUsd <= 0
          ? 'text-bad'
          : 'text-ink',
    },
    {
      id: 'avg',
      label: tp.daysStatDailyAvg,
      value: format.money(dailyAvgUsd),
      tone: 'text-ink',
    },
    {
      id: 'within',
      label: dailyCap !== null ? tp.daysStatWithinLimit : tp.daysStatActiveDays,
      value:
        dailyCap !== null
          ? fill(tp.daysWithinLimitValue, { within: withinLimitCount, total: days.length })
          : fill(tp.daysActiveValue, { active: activeDays.length, total: days.length }),
      tone: dailyCap !== null && withinLimitCount < days.length ? 'text-warn' : 'text-ink',
    },
  ];

  return (
    <Card
      span={12}
      wide
      icon={ChartColumn}
      title={tp.daysTitle}
      finding={describeMyDays(days, { money: format.money, language: format.locale })}
      info={tp.daysInfo}
      testId="portal-spend-by-day"
    >
      {used ? (
        <div className="space-y-3.5">
          <dl
            data-testid="portal-days-stats"
            className="grid grid-cols-2 gap-3 rounded-xl border border-line bg-paper/70 px-3.5 py-2.5 sm:grid-cols-4"
          >
            {stats.map((stat) => (
              <div key={stat.id} className="min-w-0">
                <dt className="truncate text-caption text-muted">{stat.label}</dt>
                <dd className={cn('mt-0.5 truncate font-mono-tabular text-body font-semibold', stat.tone)}>
                  {stat.value}
                </dd>
              </div>
            ))}
          </dl>
          <ColumnChart
            height={216}
            track={chartOpts.track}
            label={tp.daysTitle}
            x={chartOpts.x}
            series={chartOpts.series}
            mutedIndexes={chartOpts.mutedIndexes}
            referenceLine={chartOpts.referenceLine}
            barColor={chartOpts.barColor}
            table={{
              columns: [tp.colTime, tp.colCost, tp.requestsShort],
              rows: [...days].reverse().map((d) => [format.day(d.date), format.money(d.spendUsd), d.requests]),
            }}
          />
        </div>
      ) : (
        <EmptyArt title={tp.noDailySpendYet} detail={tp.daysEmptyDetail} />
      )}
    </Card>
  );
}

/** Which models got the money, and which ones this person may use. */
export function MyModelsCard({
  models,
  allowed,
  copy,
  format,
}: Words & { models: DeveloperCoachingSummary['topModels']; allowed: NonNullable<PortalMeResponse['effectiveAllowedModels']> }) {
  const tp = copy.portal;
  const [open, setOpen] = useState(false);
  return (
    <Card
      span={6}
      wide
      icon={Cpu}
      title={tp.modelsTitle}
      finding={describeMyModels(models.map((m) => ({ ...m, sharePct: m.spendSharePct })), format.locale)}
      info={tp.spendByModelSubtitle}
      testId="portal-spend-by-model"
    >
      {models.length > 0 ? (
        <BarList
          label={tp.modelsTitle}
          items={models.slice(0, 5).map((m) => ({
            id: m.modelId,
            label: m.displayName,
            value: m.spendUsd,
            display: format.money(m.spendUsd),
            right: format.percent(m.spendSharePct),
            icon: <ModelVendorIcon provider={m.provider} size={14} className="block" />,
            color: colorFor('vendor', m.provider),
          }))}
        />
      ) : (
        <EmptyArt size="sm" title={tp.spendByModelEmpty} />
      )}
      {allowed.length > 0 ? (
        <div className="mt-auto pt-4">
          <button
            type="button"
            data-testid="portal-allowed-models"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="-mx-2 flex min-h-10 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-left text-small font-medium text-mid transition-colors hover:bg-row-hover hover:text-ink sm:min-h-8"
          >
            {allowed.length === 1 ? tp.modelsAllowedOne : fill(tp.modelsAllowedCount, { n: allowed.length })}
            <ChevronDown aria-hidden="true" strokeWidth={1.75} className={cn('ml-auto size-4 text-muted transition-transform', open && 'rotate-180')} />
          </button>
          {open ? (
            <ul className="anim-fade flex flex-wrap gap-1.5 pt-2 [--d:0ms]">
              {allowed.map((m) => (
                <li key={m.modelId} className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-caption text-ink">
                  <ModelVendorIcon provider={m.provider} size={12} />
                  {m.displayName}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

/** The same kinds of tokens twice: how many there were, and what they cost. */
export function MyTokensCard({
  usage,
  error,
  onRetry,
  coaching,
  policy,
  copy,
  format,
}: Words & {
  usage: TokenUsageAnalyticsResponse | null;
  error: string | null;
  onRetry: () => void;
  coaching: DeveloperCoachingSummary | undefined;
  policy: PortalMeResponse['user']['policy'] | undefined;
}) {
  const tp = copy.portal;
  const s = usage?.summary;
  const kinds = s
    ? [
        { id: 'input', label: tp.tokenUncachedInput, color: colorFor('kind', 'input'), tokens: s.uncachedInputTokens, usd: s.inputCostUsd },
        { id: 'cached', label: tp.tokenCachedInput, color: colorFor('kind', 'cached'), tokens: s.cachedInputTokens, usd: s.cachedInputCostUsd },
        { id: 'output', label: tp.tokenOutput, color: colorFor('kind', 'output'), tokens: s.outputTokens, usd: s.outputCostUsd },
        { id: 'reasoning', label: tp.tokenReasoning, color: colorFor('kind', 'thinking'), tokens: s.thinkingTokens, usd: s.thinkingCostUsd },
      ].filter((k) => k.tokens > 0 || k.usd > 0)
    : [];
  const speed = [
    [usage?.scope.tpmLimit ?? policy?.tpmLimit, tp.velocityTokPerMin],
    [usage?.scope.rpmLimit ?? policy?.rpmLimit, tp.velocityReqPerMin],
    [usage?.scope.maxParallelRequests ?? policy?.maxParallelRequests, tp.velocityConcurrent],
  ].flatMap(([n, unit]) => (typeof n === 'number' ? [`${formatTokens(n)} ${unit}`] : []));
  const teamCache = coaching?.teamAvgCacheHitPct ?? null;

  return (
    <Card
      span={6}
      wide
      icon={Coins}
      title={tp.tokensTitle}
      finding={
        s
          ? describeMyTokens(
              {
                outputTokens: s.outputTokens + s.thinkingTokens,
                totalTokens: s.totalTokens,
                outputUsd: s.outputCostUsd + s.thinkingCostUsd,
                totalUsd: s.totalUsd,
                includesReasoning: s.thinkingTokens > 0,
              },
              format.locale,
            )
          : null
      }
      info={tp.tokensInfo}
      testId="portal-token-breakdown"
    >
      {error ? (
        <LoadError what={tp.loadErrorWhat} detail={error} onRetry={onRetry} />
      ) : !s ? (
        <Skeleton className="h-[186px] w-full" />
      ) : s.totalTokens === 0 ? (
        <EmptyArt size="sm" title={tp.tokensEmptyTitle} detail={tp.tokensEmptyDetail} />
      ) : (
        <div className="space-y-3.5">
          {(
            [
              ['tokens', tp.tokensBar, formatTokens(s.totalTokens)],
              ['usd', tp.costBar, format.money(s.totalUsd)],
            ] as const
          ).map(([key, label, total]) => (
            <div key={key}>
              <p className="mb-1.5 flex justify-between gap-3 text-small text-mid">
                {label}
                <span className="font-mono-tabular font-semibold text-ink">{total}</span>
              </p>
              <SplitBar
                height={16}
                label={label}
                parts={kinds.map((k) => ({ ...k, value: k[key], display: key === 'usd' ? format.money(k.usd) : formatTokens(k.tokens) }))}
              />
            </div>
          ))}
          <Legend items={kinds.map((k) => ({ label: k.label, color: k.color, display: formatTokens(k.tokens) }))} />
          {coaching && s.totalInputTokens > 0 ? (
            <div className="border-t border-line pt-3.5">
              <p className="mb-3 flex flex-wrap justify-between gap-x-3 text-small text-mid">
                {tp.cacheTitle}
                {s.cacheSavingsUsd > 0 ? (
                  <span>
                    {tp.tokenSavedPrefix} <b className="font-mono-tabular font-semibold text-good">{format.money(s.cacheSavingsUsd)}</b>
                  </span>
                ) : null}
              </p>
              <BarList
                label={tp.cacheTitle}
                max={100}
                items={[
                  { id: 'me', label: tp.cacheYou, value: coaching.personalCacheHitRatePct, display: format.percent(coaching.personalCacheHitRatePct), color: 'var(--viz-1)' },
                  ...(teamCache === null ? [] : [{ id: 'team', label: tp.cacheTeam, value: teamCache, display: format.percent(teamCache), color: 'var(--viz-0)' }]),
                ]}
              />
            </div>
          ) : null}
        </div>
      )}
      {speed.length > 0 ? (
        <p className="mt-auto pt-3.5 text-caption text-muted">
          {tp.speedLimits}: <span className="font-mono-tabular">{speed.join(' · ')}</span>
        </p>
      ) : null}
    </Card>
  );
}
