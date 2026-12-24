import { useState } from 'react';
import type { FinOpsEfficiencyResponse } from '@agy/shared';
import { Brain, DollarSign, RefreshCcw, User } from 'lucide-react';
import { formatDisplayCurrency, formatShortDate } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Card } from '../ui/Card';
import { KpiTabs, type KpiItem } from '../ui/KpiTabs';
import { TrendChart, formatMoney, formatPercentWhole } from '../viz';

type Metric = 'usd_per_1m' | 'cache_hit' | 'thinking_share' | 'usd_per_dev';

const ABOUT: Record<Metric, string> = {
  usd_per_1m: 'Price per 1M tokens',
  cache_hit: 'Prompts reused',
  thinking_share: 'Reasoning, share of output spend',
  usd_per_dev: 'Cost per active person',
};

/** The four figures that decide how much the same work costs, each with its own line. */
export function EfficiencyTrendCard({ efficiency }: { efficiency: FinOpsEfficiencyResponse }) {
  const [metric, setMetric] = useState<Metric>('usd_per_1m');
  const { kpis, thresholds, unitEconomicsDaily: daily, timezone } = efficiency;

  const read = (id: Metric) =>
    daily.map((d) =>
      d.requests === 0
        ? null
        : id === 'usd_per_1m'
          ? d.usdPer1mTokens
          : id === 'cache_hit'
            ? d.cacheHitRatePct
            : id === 'thinking_share'
              ? d.thinkingCostSharePct
              : d.usdPerActiveDev,
    );
  const spark = (id: Metric) => {
    const known = read(id).filter((v): v is number => v !== null);
    return known.length > 1 ? known : undefined;
  };
  const before = kpis.previousBlendedUsdPer1mTokens;
  const change = before && before > 0 ? Math.round((100 * (kpis.blendedUsdPer1mTokens - before)) / before) : null;
  const personDays = daily.reduce((n, d) => n + d.activeUsers, 0);
  const totalBillUsd = daily.reduce((n, d) => n + d.totalUsd, 0);
  const perPersonDay = personDays > 0 ? totalBillUsd / personDays : 0;
  const formatRate = (v: number) => formatDisplayCurrency(v, { decimals: v > 0 && v < 0.1 ? 3 : 2 });
  const thinkingBillSharePct = totalBillUsd > 0 ? Math.round((100 * kpis.thinkingTaxUsd) / totalBillUsd) : 0;

  const items: KpiItem[] = [
    {
      id: 'usd_per_1m',
      icon: DollarSign,
      label: 'Per 1M tokens',
      value: kpis.blendedUsdPer1mTokens,
      format: formatRate,
      chip:
        change === null
          ? null
          : { text: change === 0 ? 'Unchanged' : `${change > 0 ? '+' : '−'}${Math.abs(change)}%`, tone: change <= -2 ? 'good' : change >= 5 ? 'warn' : 'plain' },
      spark: spark('usd_per_1m'),
    },
    {
      id: 'cache_hit',
      icon: RefreshCcw,
      label: 'Prompts reused',
      value: kpis.cacheHitRatePct,
      format: formatPercentWhole,
      chip: { text: `Goal ${thresholds.cacheTargetPct}%`, tone: kpis.cacheHitRatePct >= thresholds.cacheTargetPct ? 'good' : 'warn' },
      spark: spark('cache_hit'),
    },
    {
      id: 'thinking_share',
      icon: Brain,
      label: 'Reasoning of output',
      value: kpis.thinkingCostSharePct,
      format: formatPercentWhole,
      chip:
        thinkingBillSharePct > 0
          ? {
              text: `${formatMoney(kpis.thinkingTaxUsd)} · ${thinkingBillSharePct}% of bill`,
              shortText: `${formatMoney(kpis.thinkingTaxUsd)} (${thinkingBillSharePct}%)`,
            }
          : { text: `${formatMoney(kpis.thinkingTaxUsd)} spent` },
      spark: spark('thinking_share'),
    },
    {
      id: 'usd_per_dev',
      icon: User,
      label: 'Per person / day',
      value: perPersonDay,
      format: formatMoney,
      chip: null,
      spark: spark('usd_per_dev'),
    },
  ];

  const values = read(metric);
  const isPct = metric === 'cache_hit' || metric === 'thinking_share';
  const show = isPct ? formatPercentWhole : metric === 'usd_per_1m' ? formatRate : undefined;
  const last = daily[daily.length - 1];
  return (
    <Card flush label="How efficient the spend is" testId="unit-economics-trend">
      <KpiTabs label="Efficiency figures" items={items} active={metric} onChange={(id) => setMetric(id as Metric)} />
      <div className="px-[18px] pt-3.5 pb-[18px]">
        <TrendChart
          key={metric}
          label={`${ABOUT[metric]}, by day`}
          height={220}
          x={daily.map((d) => formatShortDate(d.date))}
          series={[{ id: metric, label: ABOUT[metric], values, color: 'var(--viz-1)' }]}
          format={show}
          max={isPct ? 80 : undefined}
          target={metric === 'cache_hit' ? { value: thresholds.cacheTargetPct, label: `Goal ${thresholds.cacheTargetPct}%` } : undefined}
          todayIsPartial={metric === 'usd_per_dev' && last?.date === getTodayDateKeyInTz(timezone)}
          header={
            metric === 'usd_per_1m' ? undefined : (
              <p className="text-small text-mid">
                {ABOUT[metric]}
                {metric === 'thinking_share' ? ` · ${kpis.thinkingToOutputRatio.toFixed(1)}× reasoning to answer` : ''}
              </p>
            )
          }
          table={{
            columns: ['Day', 'Per 1M tokens', 'Reused', 'Reasoning (% out)', 'Per person', 'People'],
            rows: daily
              .filter((d) => d.requests > 0)
              .map((d) => [
                formatShortDate(d.date),
                formatRate(d.usdPer1mTokens),
                formatPercentWhole(d.cacheHitRatePct),
                formatPercentWhole(d.thinkingCostSharePct),
                formatMoney(d.usdPerActiveDev),
                d.activeUsers,
              ]),
          }}
        />
      </div>
    </Card>
  );
}
