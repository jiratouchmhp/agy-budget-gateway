import { useMemo, useState } from 'react';
import type { FinOpsEfficiencyResponse } from '@agy/shared';
import { Brain, DollarSign, RefreshCcw, User } from 'lucide-react';
import { formatDisplayCurrency, formatShortDate } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { KpiTabs, Segmented, type KpiItem } from '../ui/KpiTabs';
import { DualAxisChart, TrendChart, formatMoney, formatPercentWhole } from '../viz';
import { computePearsonCorrelation } from './plan';

type Metric = 'usd_per_1m' | 'cache_hit' | 'thinking_share' | 'usd_per_dev';
type TrendMode = 'single' | 'correlate';
type CorrelationPair = 'cache_vs_rate' | 'reasoning_vs_rate';

const ABOUT: Record<Metric, string> = {
  usd_per_1m: 'Effective rate per 1M tokens',
  cache_hit: 'Cache hit rate',
  thinking_share: 'Reasoning share of output spend',
  usd_per_dev: 'Cost per active user',
};

/** The four figures that decide how much the same work costs, with single-metric and dual-axis correlation views. */
export function EfficiencyTrendCard({ efficiency }: { efficiency: FinOpsEfficiencyResponse }) {
  const [metric, setMetric] = useState<Metric>('usd_per_1m');
  const [mode, setMode] = useState<TrendMode>('single');
  const [pair, setPair] = useState<CorrelationPair>('cache_vs_rate');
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

  const rateValues = useMemo(() => read('usd_per_1m'), [daily]);
  const cacheValues = useMemo(() => read('cache_hit'), [daily]);
  const reasoningValues = useMemo(() => read('thinking_share'), [daily]);
  const devValues = useMemo(() => read('usd_per_dev'), [daily]);

  const seriesByMetric: Record<Metric, ReadonlyArray<number | null>> = {
    usd_per_1m: rateValues,
    cache_hit: cacheValues,
    thinking_share: reasoningValues,
    usd_per_dev: devValues,
  };

  const spark = (id: Metric) => {
    const known = seriesByMetric[id].filter((v): v is number => v !== null);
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
          : {
              text: change === 0 ? 'Unchanged' : `${change > 0 ? '+' : '−'}${Math.abs(change)}%`,
              tone: change <= -2 ? 'good' : change >= 5 ? 'warn' : 'plain',
            },
      spark: spark('usd_per_1m'),
    },
    {
      id: 'cache_hit',
      icon: RefreshCcw,
      label: 'Cache hit rate',
      value: kpis.cacheHitRatePct,
      format: formatPercentWhole,
      chip: {
        text: `Target ${thresholds.cacheTargetPct}%`,
        tone: kpis.cacheHitRatePct >= thresholds.cacheTargetPct ? 'good' : 'warn',
      },
      spark: spark('cache_hit'),
    },
    {
      id: 'thinking_share',
      icon: Brain,
      label: 'Reasoning share',
      value: kpis.thinkingCostSharePct,
      format: formatPercentWhole,
      chip:
        thinkingBillSharePct > 0
          ? {
              text: `${formatMoney(kpis.thinkingTaxUsd)} · ${thinkingBillSharePct}% of spend`,
              shortText: `${formatMoney(kpis.thinkingTaxUsd)} (${thinkingBillSharePct}%)`,
            }
          : { text: `${formatMoney(kpis.thinkingTaxUsd)} spent` },
      spark: spark('thinking_share'),
    },
    {
      id: 'usd_per_dev',
      icon: User,
      label: 'Cost per user / day',
      value: perPersonDay,
      format: formatMoney,
      chip: null,
      spark: spark('usd_per_dev'),
    },
  ];

  const handleKpiTabChange = (id: string) => {
    const next = id as Metric;
    setMetric(next);
    if (mode === 'correlate') {
      if (next === 'cache_hit') {
        setPair('cache_vs_rate');
      } else if (next === 'thinking_share') {
        setPair('reasoning_vs_rate');
      } else {
        setMode('single');
      }
    }
  };

  const handleModeChange = (nextMode: TrendMode) => {
    setMode(nextMode);
    if (nextMode === 'correlate') {
      if (metric === 'thinking_share') setPair('reasoning_vs_rate');
      else setPair('cache_vs_rate');
    }
  };

  const handlePairChange = (nextPair: CorrelationPair) => {
    setPair(nextPair);
    setMetric(nextPair === 'cache_vs_rate' ? 'cache_hit' : 'thinking_share');
  };

  const xLabels = useMemo(() => daily.map((d) => formatShortDate(d.date)), [daily]);
  const xTitles = useMemo(
    () =>
      daily.map((d) =>
        d.requests > 0
          ? `${formatShortDate(d.date)} · ${d.requests.toLocaleString('en-US')} ${d.requests === 1 ? 'request' : 'requests'}`
          : `${formatShortDate(d.date)} · No traffic`,
      ),
    [daily],
  );

  const isCacheCorr = pair === 'cache_vs_rate';
  const leftCorrValues = isCacheCorr ? cacheValues : reasoningValues;
  const corrStat = useMemo(
    () => computePearsonCorrelation(leftCorrValues, rateValues),
    [leftCorrValues, rateValues],
  );

  const corrChip = useMemo(() => {
    if (!corrStat) return null;
    const { r } = corrStat;
    const rText = `r = ${r < 0 ? '−' : r > 0 ? '+' : ''}${Math.abs(r).toFixed(2)}`;
    if (isCacheCorr) {
      if (r <= -0.3) return { text: `${rText} · higher cache lowers token rate`, tone: 'good' as const };
      if (r >= 0.3) return { text: `${rText} · model mix offsets cache`, tone: 'warn' as const };
      return { text: `${rText} · weak daily correlation`, tone: 'plain' as const };
    }
    if (r >= 0.3) return { text: `${rText} · reasoning raises token rate`, tone: 'warn' as const };
    if (r <= -0.3) return { text: `${rText} · negative correlation`, tone: 'good' as const };
    return { text: `${rText} · weak daily correlation`, tone: 'plain' as const };
  }, [corrStat, isCacheCorr]);

  const values = seriesByMetric[metric];
  const isPct = metric === 'cache_hit' || metric === 'thinking_share';
  const show = isPct ? formatPercentWhole : metric === 'usd_per_1m' ? formatRate : undefined;
  const last = daily[daily.length - 1];

  const activeKpiTab =
    mode === 'correlate' ? (isCacheCorr ? 'cache_hit' : 'thinking_share') : metric;

  return (
    <Card flush label="Unit economics" testId="unit-economics-trend">
      <KpiTabs
        label="Efficiency figures"
        items={items}
        active={activeKpiTab}
        onChange={handleKpiTabChange}
      />
      <div className="px-[18px] pt-3.5 pb-[18px]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              label="Efficiency chart mode"
              testId="efficiency-mode-toggle"
              value={mode}
              onChange={handleModeChange}
              options={[
                { id: 'single', label: 'Single metric', testId: 'efficiency-mode-single' },
                { id: 'correlate', label: 'Correlate', testId: 'efficiency-mode-correlate' },
              ]}
            />
            {mode === 'correlate' ? (
              <Segmented
                label="Correlation pair"
                testId="efficiency-correlation-pair"
                value={pair}
                onChange={handlePairChange}
                options={[
                  { id: 'cache_vs_rate', label: 'Cache hit vs. token rate', testId: 'efficiency-corr-cache' },
                  { id: 'reasoning_vs_rate', label: 'Reasoning vs. token rate', testId: 'efficiency-corr-reasoning' },
                ]}
              />
            ) : null}
          </div>
          {mode === 'correlate' && corrChip ? (
            <Chip tone={corrChip.tone} className="font-mono-tabular">
              {corrChip.text}
            </Chip>
          ) : null}
        </div>

        {mode === 'correlate' ? (
          <DualAxisChart
            key={pair}
            testId="efficiency-correlation-chart"
            label={
              isCacheCorr
                ? 'Cache hit rate compared with effective rate per 1M tokens, by day'
                : 'Reasoning token cost share compared with effective rate per 1M tokens, by day'
            }
            height={236}
            x={xLabels}
            titles={xTitles}
            left={{
              id: isCacheCorr ? 'cache_hit' : 'thinking_share',
              label: isCacheCorr ? 'Cache hit rate' : 'Reasoning share',
              values: leftCorrValues,
              color: isCacheCorr ? 'var(--viz-2)' : 'var(--viz-3)',
              format: formatPercentWhole,
              tickFormat: formatPercentWhole,
              kind: 'columns',
              min: 0,
              max: 100,
            }}
            right={{
              id: 'usd_per_1m',
              label: 'Effective rate / 1M tokens',
              values: rateValues,
              color: 'var(--viz-1)',
              format: formatRate,
              tickFormat: formatRate,
            }}
            target={
              isCacheCorr
                ? {
                    value: thresholds.cacheTargetPct,
                    label: `Target ${thresholds.cacheTargetPct}%`,
                    axis: 'left',
                    color: 'var(--good)',
                  }
                : undefined
            }
            table={{
              columns: [
                { label: 'Day', align: 'left' },
                { label: isCacheCorr ? 'Cache hit rate' : 'Reasoning share', align: 'right' },
                { label: 'Effective rate / 1M', align: 'right' },
                { label: 'Daily spend', align: 'right' },
                { label: 'Requests', align: 'right' },
              ],
              rows: daily
                .filter((d) => d.requests > 0)
                .map((d) => [
                  formatShortDate(d.date),
                  formatPercentWhole(isCacheCorr ? d.cacheHitRatePct : d.thinkingCostSharePct),
                  formatRate(d.usdPer1mTokens),
                  formatMoney(d.totalUsd),
                  d.requests.toLocaleString('en-US'),
                ]),
            }}
          />
        ) : (
          <TrendChart
            key={metric}
            label={`${ABOUT[metric]}, by day`}
            height={220}
            x={xLabels}
            series={[{ id: metric, label: ABOUT[metric], values, color: 'var(--viz-1)' }]}
            format={show}
            max={isPct ? 80 : undefined}
            target={
              metric === 'cache_hit'
                ? { value: thresholds.cacheTargetPct, label: `Target ${thresholds.cacheTargetPct}%` }
                : undefined
            }
            todayIsPartial={metric === 'usd_per_dev' && last?.date === getTodayDateKeyInTz(timezone)}
            header={
              metric === 'usd_per_1m' ? undefined : (
                <p className="text-small text-mid">
                  {ABOUT[metric]}
                  {metric === 'thinking_share'
                    ? ` · ${kpis.thinkingToOutputRatio.toFixed(1)}× reasoning-to-output ratio`
                    : ''}
                </p>
              )
            }
            table={{
              columns: ['Day', 'Rate / 1M tokens', 'Cache hit', 'Reasoning share', 'Per user', 'Users'],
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
        )}
      </div>
    </Card>
  );
}
