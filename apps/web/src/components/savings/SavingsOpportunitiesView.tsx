import { useMemo, useState } from 'react';
import {
  describeListPrice,
  describeModelShare,
  describePriceSpread,
  type FinOpsAnomaly,
  type FinOpsEfficiencyResponse,
  type FinOpsRecommendation,
  type RunawayBurstEvent,
  type SeriesResponse,
} from '@agy/shared';
import { DollarSign, Sparkles, Target, TrendingDown } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse, ListFinOpsAnomaliesResponse } from '../../api/client';
import { Link } from '../../router';
import { formatPercent, formatUsdSubtitle } from '../../utils/format';
import { computeCombinedMonthlySavings } from '../finops/finopsFormat';
import { KeyList, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { ModelVendorIcon } from '../icons/BrandIcons';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { CountUp } from '../ui/CountUp';
import { EmptyArt } from '../ui/EmptyArt';
import { linkClass } from '../ui/Page';
import { BubbleChart, DonutChart, StepsChart, formatMoney } from '../viz';
import { AnomalySpendTimelineCard } from './AnomalySpendTimelineCard';
import { BurstsCard } from './BurstsCard';
import { EfficiencyTrendCard } from './EfficiencyTrendCard';
import { RecommendationCards } from './RecommendationCards';
import { UnusualSpendCard } from './UnusualSpendCard';

const PART_LOOK: Partial<Record<FinOpsRecommendation['category'], { label: string; color: string }>> = {
  prompt_cache: { label: 'Prompt caching', color: 'var(--viz-1)' },
  long_context: { label: 'Long-context trimming', color: 'var(--viz-2)' },
  model_routing: { label: 'Model routing', color: 'var(--viz-3)' },
  thinking_tax: { label: 'Reasoning optimization', color: 'var(--viz-4)' },
};

function ListPriceCard({ usage }: { usage: Request<ExtendedTokenUsageAnalyticsResponse> }) {
  const s = usage.data?.summary;
  const saved = (s?.cacheSavingsUsd ?? 0) + (s?.downgradeSavingsUsd ?? 0);
  return (
    <Card
      span={7}
      wide
      icon={TrendingDown}
      tone="good"
      title="List price vs. actual spend"
      finding={s ? (describeListPrice(s.totalUsd, saved) ?? 'No savings off list price yet.') : null}
      info="Starts from list-price spend before discounts. Prompt caching serves repeated inputs at reduced rates, and auto-downgrade routes requests near limits to fallback models."
      action={
        s ? (
          <span data-testid="savings-already-realised" title={formatUsdSubtitle(saved, 0) ?? undefined}>
            <Chip tone={saved > 0 ? 'good' : 'plain'}>{formatMoney(saved)} saved</Chip>
          </span>
        ) : undefined
      }
    >
      <Loaded request={usage} what="List price" height={284}>
        {({ summary }) => (
          <StepsChart
            label="Spend bridge from list price to actual spend"
            height={244}
            steps={[
              { id: 'list', label: 'List price', value: summary.totalUsd + saved, kind: 'total', color: 'var(--viz-0)' },
              { id: 'cache', label: 'Prompt cache', value: -summary.cacheSavingsUsd, kind: 'change', color: 'var(--good-fill)' },
              { id: 'cheaper', label: 'Model downgrades', value: -summary.downgradeSavingsUsd, kind: 'change', color: 'var(--good-fill)' },
              { id: 'paid', label: 'Actual spend', value: summary.totalUsd, kind: 'total', color: 'var(--viz-1)' },
            ]}
            table={{
              columns: ['Step', 'Amount'],
              rows: [
                ['List price', formatMoney(summary.totalUsd + saved)],
                ['Prompt cache', formatMoney(-summary.cacheSavingsUsd)],
                ['Model downgrades', formatMoney(-summary.downgradeSavingsUsd)],
                ['Actual spend', formatMoney(summary.totalUsd)],
              ],
            }}
          />
        )}
      </Loaded>
    </Card>
  );
}

function PotentialCard({ efficiency, longRequests }: { efficiency: FinOpsEfficiencyResponse; longRequests: number }) {
  const { combinedMonthlyUsd: total, parts } = useMemo(
    () => computeCombinedMonthlySavings(efficiency, efficiency.recommendations),
    [efficiency],
  );
  const { kpis, thresholds } = efficiency;
  const routingNote =
    efficiency.recommendations.find((r) => r.category === 'model_routing')?.assumptionLabel ??
    'Economy tier shift';
  const notes: Partial<Record<FinOpsRecommendation['category'], string>> = {
    prompt_cache: `${Math.round(kpis.cacheHitRatePct)}% → ${thresholds.cacheTargetPct}%`,
    long_context: `${longRequests.toLocaleString('en-US')} prompts`,
    thinking_tax: `${Math.round(kpis.thinkingCostSharePct)}% of output`,
    model_routing: routingNote,
  };
  const shown = parts
    .map((p) => ({ ...p, id: p.category, label: PART_LOOK[p.category]?.label ?? 'Other', color: PART_LOOK[p.category]?.color ?? 'var(--viz-0)' }))
    .sort((a, b) => b.usd - a.usd);
  const amount = formatMoney(total);
  return (
    <Card
      span={5}
      wide
      icon={Sparkles}
      tone="good"
      title="Potential monthly savings"
      finding={total > 0 ? `**${amount} / month** combined.` : null}
      info="Combined estimate accounts for overlapping optimizations so savings are not double-counted."
      action={
        <Link to={{ page: 'savings', view: 'plan' }} className="ledger-btn-secondary ledger-btn-sm">
          Open planner
        </Link>
      }
    >
      {total > 0 ? (
        <div className="flex flex-1 flex-wrap items-center gap-x-5 gap-y-3">
          <div className="w-[164px] shrink-0 max-sm:mx-auto">
            <DonutChart
              label="Estimated monthly savings by lever"
              height={164}
              parts={shown.map((p) => ({ id: p.id, label: p.label, value: p.usd, color: p.color }))}
              centre={
                <>
                  <span
                    data-testid="savings-combined-potential"
                    title={formatUsdSubtitle(total, 0) ?? undefined}
                    className={`${amount.length > 7 ? 'text-title' : 'text-display'} font-semibold tracking-[-0.025em]`}
                  >
                    <CountUp value={total} format={(v) => formatMoney(total >= 100 ? Math.round(v) : v)} display={amount} />
                  </span>
                  <span className="text-caption text-muted">per month</span>
                </>
              }
            />
          </div>
          <KeyList
            className="min-w-[180px] flex-1"
            rows={shown.map((p) => ({ id: p.id, color: p.color, label: p.label, note: notes[p.category], value: formatMoney(p.usd) }))}
          />
        </div>
      ) : (
        <div data-testid="savings-combined-potential" className="flex flex-1">
          <EmptyArt size="sm" scene="done" title="No significant savings opportunities" detail={`Recommendations appear when an optimization saves at least ${formatMoney(1)} per month.`} />
        </div>
      )}
    </Card>
  );
}

function ModelCards({ efficiency }: { efficiency: FinOpsEfficiencyResponse }) {
  const [showAllPrices, setShowAllPrices] = useState(false);
  const models = efficiency.modelEfficiency.filter((m) => m.requestCount > 0);
  const priced = [...models].filter((m) => m.effectiveUsdPer1mTokens > 0).sort((a, b) => b.effectiveUsdPer1mTokens - a.effectiveUsdPer1mTokens);
  const several = models.length > 1;
  // Always keep the cheapest compared model visible beside the top expensive models so the finding matches the chart.
  const shownPriced =
    showAllPrices || priced.length <= 6
      ? priced
      : [...priced.slice(0, 5), priced[priced.length - 1]];
  return (
    <>
      {several ? (
        <Card
          span={6}
          wide
          icon={Target}
          title="Spend vs. request share"
          finding={describeModelShare(models)}
          info="Bubble size reflects total spend. Models above the diagonal account for a higher share of spend than request volume."
          action={
            <Link to={{ page: 'models' }} className={linkClass}>
              Models
            </Link>
          }
          testId="model-efficiency-matrix"
        >
          <BubbleChart
            label="Share of requests against share of spend, by model"
            height={352}
            xLabel="Share of requests"
            yLabel="Share of spend"
            fairLine
            points={models.map((m) => ({
              id: m.modelId,
              label: m.displayName,
              x: m.requestSharePct,
              y: m.spendSharePct,
              size: m.totalUsd,
              icon: <ModelVendorIcon provider={m.provider} modelId={m.modelId} size={14} />,
            }))}
            table={{
              columns: ['Model', 'Request share', 'Spend share', 'Spend', 'Effective rate / 1M', 'Cache hit', 'Reasoning'],
              rows: models.map((m) => [
                m.displayName,
                formatPercent(m.requestSharePct),
                formatPercent(m.spendSharePct),
                formatMoney(m.totalUsd),
                formatMoney(m.effectiveUsdPer1mTokens),
                `${Math.round(m.cacheHitRatePct)}%`,
                `${Math.round(m.thinkingCostSharePct)}%`,
              ]),
            }}
          />
        </Card>
      ) : null}
      {priced.length > 0 ? (
        <Card
          span={several ? 6 : 12}
          wide
          icon={DollarSign}
          title="Effective rate per 1M tokens"
          finding={describePriceSpread(priced.map((m) => ({ displayName: m.displayName, usdPer1m: m.effectiveUsdPer1mTokens })))}
          info="Effective blended rate per 1M tokens after cache discounts and observed input/output ratios."
          action={
            priced.length > 6 ? (
              <button type="button" onClick={() => setShowAllPrices((v) => !v)} className={linkClass}>
                {showAllPrices ? 'Show fewer' : `Show all ${priced.length}`}
              </button>
            ) : undefined
          }
        >
          <BarList
            label="Effective rate per 1M tokens"
            items={shownPriced.map((m) => ({
              id: m.modelId,
              label: m.displayName,
              value: m.effectiveUsdPer1mTokens,
              display: formatMoney(m.effectiveUsdPer1mTokens),
              color: 'var(--heat-4)',
              icon: <ModelVendorIcon provider={m.provider} modelId={m.modelId} size={14} />,
            }))}
          />
        </Card>
      ) : null}
    </>
  );
}

/** What was saved, what can still be saved, and where the money goes. */
export function SavingsOpportunitiesView({
  efficiency,
  usage,
  lengths,
  anomalies,
}: {
  efficiency: FinOpsEfficiencyResponse;
  usage: Request<ExtendedTokenUsageAnalyticsResponse>;
  lengths: Request<SeriesResponse>;
  anomalies?: Request<ListFinOpsAnomaliesResponse>;
}) {
  const [highlightedAnomaly, setHighlightedAnomaly] = useState<{
    anomaly: FinOpsAnomaly;
    signal: number;
  } | null>(null);
  const [highlightedBurst, setHighlightedBurst] = useState<{
    key: string;
    signal: number;
  } | null>(null);

  const combined = useMemo(
    () => computeCombinedMonthlySavings(efficiency, efficiency.recommendations),
    [efficiency],
  );
  const totalRequests =
    usage.data?.summary.requestCount ??
    efficiency.modelEfficiency.reduce((s, m) => s + m.requestCount, 0);
  const totalSpendUsd =
    usage.data?.summary.totalUsd ??
    efficiency.modelEfficiency.reduce((s, m) => s + m.totalUsd, 0);
  const hasRequests =
    totalRequests > 0 || efficiency.unitEconomicsDaily.some((d) => d.requests > 0);
  const tooLittleToAnalyze =
    hasRequests &&
    totalRequests < 50 &&
    totalSpendUsd < 1 &&
    combined.combinedMonthlyUsd < 1 &&
    efficiency.runawayBursts.length === 0;

  if (!hasRequests) {
    return (
      <div data-testid="savings-opportunities-view">
        <Grid>
          <Card label="Savings">
            <EmptyArt title="No requests in this period" detail="Recommendations appear once model usage is recorded." />
          </Card>
        </Grid>
      </div>
    );
  }

  if (tooLittleToAnalyze) {
    return (
      <div data-testid="savings-opportunities-view">
        <Grid>
          <Card label="Savings">
            <EmptyArt
              title="Insufficient usage for savings analysis"
              detail={`This period has ${totalRequests.toLocaleString('en-US')} ${totalRequests === 1 ? 'request' : 'requests'} (${formatMoney(totalSpendUsd)}). Recommendations and model comparisons appear once more traffic is recorded.`}
            />
          </Card>
        </Grid>
      </div>
    );
  }

  return (
    <div className="space-y-[18px]" data-testid="savings-opportunities-view">
      <Grid>
        <ListPriceCard usage={usage} />
        <PotentialCard
          efficiency={efficiency}
          longRequests={lengths.data?.promptLengths?.pastPriceStep.requests ?? efficiency.kpis.longContextCliffRequests}
        />
      </Grid>
      {efficiency.recommendations.length > 0 ? (
        <div data-testid="savings-recommendations-section">
          <Grid>
            <RecommendationCards
              efficiency={efficiency}
              lengths={lengths}
              hasOverlapReduction={combined.hasOverlapReduction}
              combinedParts={combined.parts}
            />
          </Grid>
        </div>
      ) : null}
      <Grid>
        <ModelCards efficiency={efficiency} />
        <EfficiencyTrendCard efficiency={efficiency} />
        <AnomalySpendTimelineCard
          efficiency={efficiency}
          anomalies={anomalies?.data?.anomalies ?? []}
          onSelectAnomaly={(anomaly) =>
            setHighlightedAnomaly((prev) => ({ anomaly, signal: (prev?.signal ?? 0) + 1 }))
          }
          onSelectBurst={(burst: RunawayBurstEvent) =>
            setHighlightedBurst((prev) => ({
              key: `${burst.userId}-${burst.hourIso}`,
              signal: (prev?.signal ?? 0) + 1,
            }))
          }
        />
        <BurstsCard
          efficiency={efficiency}
          highlightedBurstKey={highlightedBurst?.key ?? null}
          highlightSignal={highlightedBurst?.signal ?? 0}
        />
        <UnusualSpendCard
          efficiency={efficiency}
          span={efficiency.runawayBursts.length === 0 ? 6 : 12}
          highlightedAnomalyId={highlightedAnomaly?.anomaly.anomalyId ?? null}
          highlightedAnomalyStatus={highlightedAnomaly?.anomaly.status ?? null}
          highlightSignal={highlightedAnomaly?.signal ?? 0}
          onAnomaliesChanged={anomalies?.reload}
        />
      </Grid>
    </div>
  );
}
