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
import { ColumnChart } from '../viz';
import type { MyFormat } from './format';

interface Words {
  copy: PortalCopy;
  format: MyFormat;
}

/** What each of the last 14 days cost. Today is paler because it is not over. */
export function MyDaysCard({ days, copy, format }: Words & { days: DeveloperCoachingSummary['dailyBurn14d'] }) {
  const tp = copy.portal;
  const labels = days.map((d) => format.day(d.date));
  const used = days.some((d) => d.requests > 0 || d.spendUsd > 0);
  return (
    <Card
      span={7}
      wide
      icon={ChartColumn}
      title={tp.daysTitle}
      finding={describeMyDays(days, { money: format.money, language: format.locale })}
      info={tp.daysInfo}
      testId="portal-spend-by-day"
    >
      {used ? (
        <ColumnChart
          height={196}
          track
          label={tp.daysTitle}
          x={labels}
          series={[{ id: 'spend', label: tp.colCost, color: 'var(--viz-1)', values: days.map((d) => d.spendUsd) }]}
          mutedIndexes={[days.length - 1]}
          table={{
            columns: [tp.colTime, tp.colCost, tp.requestsShort],
            rows: [...days].reverse().map((d) => [format.day(d.date), format.money(d.spendUsd), d.requests]),
          }}
        />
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
      span={5}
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
