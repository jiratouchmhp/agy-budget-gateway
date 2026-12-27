import { TrendingUp } from 'lucide-react';
import type { PortalRunningTotalSeries } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { ColumnChart, RunningTotal, type VizTable } from '../viz';
import { getPortalDeepDiveCopy } from './deepDiveCopy';
import type { MyFormat } from './format';

const DAY_MS = 86_400_000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export interface RunningTotalViewModel {
  hasSpend: boolean;
  isCurrentMonth: boolean;
  days: readonly string[];
  dailyUsd: readonly number[];
  cumulativeUsd: readonly number[];
  totalDays: number;
  spentUsd: number;
  capUsd: number | null;
  downgradeUsd: number | null;
  cheaperPct: number | null;
  stopPct: number;
  watchOnly: boolean;
  projectedEndUsd: number | null;
  displayForecastUsd: number | null;
}

/** Computes the total days in the current billing month from the first day key (`YYYY-MM-DD`). */
export function computeBillingMonthTotalDays(days: readonly string[], isCurrentMonth: boolean): number {
  if (!isCurrentMonth || days.length === 0) return days.length;
  const match = YMD_RE.exec(days[0] ?? '');
  if (!match) return Math.max(days.length, 30);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startUtc = Date.UTC(year, month - 1, day);
  const nextUtc = Date.UTC(year, month, day);
  const span = Math.round((nextUtc - startUtc) / DAY_MS);
  if (!Number.isFinite(span) || span < 28 || span > 31) {
    return Math.max(days.length, 30);
  }
  return Math.max(days.length, span);
}

/** Derives chart and headline inputs from `portalMe.runningTotal` and user policy. */
export function computeRunningTotalViewModel({
  runningTotal,
  periodRange,
  policy,
}: {
  runningTotal: PortalRunningTotalSeries | undefined;
  periodRange: string;
  policy: PortalMeResponse['user']['policy'] | undefined;
}): RunningTotalViewModel {
  const days = runningTotal?.days ?? [];
  const dailyUsd = runningTotal?.dailyUsd ?? [];
  const cumulativeUsd = runningTotal?.cumulativeUsd ?? [];
  const isCurrentMonth = periodRange === 'mtd';
  const totalDays = computeBillingMonthTotalDays(days, isCurrentMonth);
  const spentUsd =
    cumulativeUsd.length > 0
      ? cumulativeUsd[cumulativeUsd.length - 1]
      : dailyUsd.reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0);
  const hasSpend = days.length > 0 && (spentUsd > 0 || dailyUsd.some((v) => v > 0));

  const rawCap = runningTotal?.monthlyCapUsd ?? 0;
  const uncapped = Boolean(policy?.monthlyUncapped) || rawCap <= 0;
  const capUsd = uncapped ? null : rawCap;
  const downgradeUsd =
    capUsd !== null && typeof runningTotal?.downgradeUsd === 'number' && runningTotal.downgradeUsd > 0
      ? runningTotal.downgradeUsd
      : null;
  const cheaperPct =
    capUsd !== null
      ? downgradeUsd !== null
        ? Math.round((downgradeUsd / capUsd) * 100)
        : (policy?.downgradePct ?? 90)
      : null;
  const stopPct = policy?.hardStopPct ?? 100;
  const watchOnly = policy?.enforcementMode === 'shadow';

  const rawProjected = runningTotal?.projectedEomUsd ?? 0;
  const displayForecastUsd = isCurrentMonth && rawProjected > 0 ? Math.max(spentUsd, rawProjected) : null;
  const projectedEndUsd =
    isCurrentMonth && days.length > 0 && days.length < totalDays && displayForecastUsd !== null
      ? displayForecastUsd
      : null;

  return {
    hasSpend,
    isCurrentMonth,
    days,
    dailyUsd,
    cumulativeUsd,
    totalDays,
    spentUsd,
    capUsd,
    downgradeUsd,
    cheaperPct,
    stopPct,
    watchOnly,
    projectedEndUsd,
    displayForecastUsd,
  };
}

/**
 * When `monthlyUncapped` is true (default): renders a crisp Daily spend vs. Daily allowance `ColumnChart`
 * over the selected period (up to 30 days) with a horizontal daily allowance reference line.
 * When an explicit optional monthly personal ceiling is enabled: renders the cumulative burn curve against that ceiling.
 */
export function MyRunningTotalCard({
  runningTotal,
  periodRange,
  periodLabel,
  policy,
  dailyLimitUsd = null,
  downgradePct,
  copy,
  format,
}: {
  runningTotal: PortalRunningTotalSeries | undefined;
  periodRange: string;
  periodLabel: string;
  policy: PortalMeResponse['user']['policy'] | undefined;
  dailyLimitUsd?: number | null;
  downgradePct?: number;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const dc = getPortalDeepDiveCopy(format.locale).runningTotal;
  const vm = computeRunningTotalViewModel({ runningTotal, periodRange, policy });

  const resolvedDailyCap =
    typeof dailyLimitUsd === 'number' && Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0
      ? dailyLimitUsd
      : typeof policy?.dailyUsdLimit === 'number' && Number.isFinite(policy.dailyUsdLimit) && policy.dailyUsdLimit > 0
        ? policy.dailyUsdLimit
        : null;
  const dailyMode = vm.capUsd === null;
  const effectiveDowngradePct = downgradePct ?? policy?.downgradePct ?? 90;

  if (dailyMode) {
    const activeVals = vm.dailyUsd.filter((v) => v > 0);
    const dailyAvgUsd =
      activeVals.length > 0 ? activeVals.reduce((s, v) => s + v, 0) / activeVals.length : 0;
    const peakUsd = vm.dailyUsd.length > 0 ? Math.max(...vm.dailyUsd, 0) : 0;
    const daysAtCap =
      resolvedDailyCap !== null ? vm.dailyUsd.filter((v) => v >= resolvedDailyCap).length : 0;
    const downgradeThreshold =
      resolvedDailyCap !== null
        ? (resolvedDailyCap * Math.min(100, Math.max(1, effectiveDowngradePct))) / 100
        : null;

    let dailyFinding: string | null = null;
    if (vm.hasSpend) {
      if (resolvedDailyCap !== null && daysAtCap > 0) {
        const overLabel =
          format.locale === 'th'
            ? `${daysAtCap} วัน`
            : `${daysAtCap} ${daysAtCap === 1 ? 'day' : 'days'}`;
        dailyFinding = fill(dc.dailyFindingOver, {
          spent: format.money(vm.spentUsd),
          period: periodLabel,
          over: overLabel,
          cap: format.money(resolvedDailyCap),
        });
      } else if (resolvedDailyCap !== null) {
        dailyFinding = fill(dc.dailyFindingWithin, {
          spent: format.money(vm.spentUsd),
          period: periodLabel,
          cap: format.money(resolvedDailyCap),
        });
      } else {
        dailyFinding = fill(dc.dailyFindingNoCap, {
          spent: format.money(vm.spentUsd),
          period: periodLabel,
          avg: format.money(dailyAvgUsd),
        });
      }
    }

    const dailyFacts: Array<{ label: string; value: string; tone?: 'bad' | 'hot' | 'ink' }> = [
      { label: vm.isCurrentMonth ? dc.spentSoFar : dc.periodTotal, value: format.money(vm.spentUsd) },
      { label: dc.dailyAvgStat, value: format.money(dailyAvgUsd) },
      {
        label: dc.peakDayStat,
        value: format.money(peakUsd),
        tone:
          resolvedDailyCap !== null && peakUsd >= resolvedDailyCap
            ? 'bad'
            : downgradeThreshold !== null && peakUsd >= downgradeThreshold
              ? 'hot'
              : 'ink',
      },
      {
        label: dc.dailyAllowanceStat,
        value: resolvedDailyCap !== null ? `${format.money(resolvedDailyCap)}/d` : dc.noCap,
      },
    ];

    const dailyTable: VizTable = {
      columns: [
        { label: dc.colDay },
        { label: dc.colDaily, align: 'right' },
      ],
      rows: vm.days.map((day, idx) => [format.day(day), format.money(vm.dailyUsd[idx] ?? 0)]),
    };

    return (
      <Card
        span={12}
        wide
        icon={TrendingUp}
        title={dc.dailyTitle}
        finding={dailyFinding}
        info={dc.dailyInfo}
        testId="portal-running-total-card"
      >
        {vm.hasSpend ? (
          <div className="space-y-3.5">
            <dl
              data-testid="portal-running-total-facts"
              className="flex flex-wrap gap-x-5 gap-y-1.5 text-small text-mid"
            >
              {dailyFacts.map((fact) => (
                <div key={fact.label} className="flex items-baseline gap-1.5">
                  <dt>{fact.label}</dt>
                  <dd
                    className={
                      fact.tone === 'bad'
                        ? 'font-mono-tabular font-semibold text-bad'
                        : fact.tone === 'hot'
                          ? 'font-mono-tabular font-semibold text-hot'
                          : 'font-mono-tabular font-semibold text-ink'
                    }
                  >
                    {fact.value}
                  </dd>
                </div>
              ))}
            </dl>
            <ColumnChart
              height={232}
              track
              label={dc.dailyChartLabel}
              x={vm.days.map((d) => format.day(d))}
              series={[
                {
                  id: 'daily-spend',
                  label: copy.portal.colCost,
                  color: 'var(--viz-1)',
                  values: vm.dailyUsd,
                },
              ]}
              mutedIndexes={vm.isCurrentMonth && vm.days.length > 0 ? [vm.days.length - 1] : []}
              referenceLine={
                resolvedDailyCap !== null
                  ? {
                      value: resolvedDailyCap,
                      label: fill(dc.dailyAllowanceLine, { cap: format.money(resolvedDailyCap) }),
                      color: 'var(--hot-fill)',
                    }
                  : undefined
              }
              barColor={
                resolvedDailyCap !== null
                  ? (_idx, value) => {
                      if (value >= resolvedDailyCap) return 'var(--bad-fill)';
                      if (downgradeThreshold !== null && value >= downgradeThreshold) {
                        return 'var(--warn-fill)';
                      }
                      return 'var(--viz-1)';
                    }
                  : undefined
              }
              format={format.money}
              table={dailyTable}
            />
          </div>
        ) : (
          <EmptyArt size="sm" title={dc.emptyTitle} detail={dc.emptyDetail} />
        )}
      </Card>
    );
  }

  let finding: string | null = null;
  if (vm.hasSpend) {
    if (vm.isCurrentMonth && vm.displayForecastUsd !== null) {
      if (vm.capUsd !== null && vm.displayForecastUsd >= vm.capUsd) {
        finding = fill(dc.findingOverCap, {
          end: format.money(vm.displayForecastUsd),
          cap: format.money(vm.capUsd),
        });
      } else if (vm.downgradeUsd !== null && vm.displayForecastUsd >= vm.downgradeUsd) {
        finding = fill(dc.findingOverDowngrade, {
          end: format.money(vm.displayForecastUsd),
          downgrade: format.money(vm.downgradeUsd),
        });
      } else if (vm.capUsd !== null) {
        finding = fill(dc.findingOnTrack, {
          spent: format.money(vm.spentUsd),
          cap: format.money(vm.capUsd),
          end: format.money(vm.displayForecastUsd),
        });
      } else {
        finding = fill(dc.findingUncapped, {
          spent: format.money(vm.spentUsd),
          end: format.money(vm.displayForecastUsd),
        });
      }
    } else {
      finding = fill(dc.findingPeriodTotal, {
        spent: format.money(vm.spentUsd),
        period: periodLabel,
      });
    }
  }

  const facts: Array<{ label: string; value: string; tone?: 'bad' | 'hot' | 'ink' }> = [
    {
      label: vm.isCurrentMonth ? dc.spentSoFar : dc.periodTotal,
      value: format.money(vm.spentUsd),
    },
    ...(vm.displayForecastUsd !== null
      ? [
          {
            label: dc.monthEndForecast,
            value: format.money(vm.displayForecastUsd),
            tone: (
              vm.capUsd !== null && vm.displayForecastUsd >= vm.capUsd
                ? 'bad'
                : vm.downgradeUsd !== null && vm.displayForecastUsd >= vm.downgradeUsd
                  ? 'hot'
                  : 'ink'
            ) as 'bad' | 'hot' | 'ink',
          },
        ]
      : []),
    ...(vm.downgradeUsd !== null && vm.cheaperPct !== null
      ? [
          {
            label: fill(dc.cheaperAt, { pct: vm.cheaperPct }),
            value: format.money(vm.downgradeUsd),
          },
        ]
      : []),
    {
      label: dc.monthlyCap,
      value: vm.capUsd !== null ? format.money(vm.capUsd) : dc.noCap,
    },
  ];

  const table: VizTable = {
    columns: [
      { label: dc.colDay },
      { label: dc.colDaily, align: 'right' },
      { label: dc.colCumulative, align: 'right' },
    ],
    rows: vm.days.map((day, idx) => [
      format.day(day),
      format.money(vm.dailyUsd[idx] ?? 0),
      format.money(vm.cumulativeUsd[idx] ?? 0),
    ]),
  };

  return (
    <Card
      span={12}
      wide
      icon={TrendingUp}
      title={dc.title}
      finding={finding}
      info={dc.info}
      testId="portal-running-total-card"
    >
      {vm.hasSpend ? (
        <RunningTotal
          height={252}
          label={dc.chartLabel}
          days={vm.days}
          dayTotals={vm.dailyUsd}
          totalDays={vm.totalDays}
          capUsd={vm.capUsd}
          projectedEndUsd={vm.projectedEndUsd}
          cheaperPct={vm.cheaperPct}
          stopPct={vm.stopPct}
          watchOnly={vm.watchOnly}
          locale={format.locale}
          format={format.money}
          table={table}
          header={
            <dl
              data-testid="portal-running-total-facts"
              className="flex flex-wrap gap-x-5 gap-y-1.5 text-small text-mid"
            >
              {facts.map((fact) => (
                <div key={fact.label} className="flex items-baseline gap-1.5">
                  <dt>{fact.label}</dt>
                  <dd
                    className={
                      fact.tone === 'bad'
                        ? 'font-mono-tabular font-semibold text-bad'
                        : fact.tone === 'hot'
                          ? 'font-mono-tabular font-semibold text-hot'
                          : 'font-mono-tabular font-semibold text-ink'
                    }
                  >
                    {fact.value}
                  </dd>
                </div>
              ))}
            </dl>
          }
        />
      ) : (
        <EmptyArt size="sm" title={dc.emptyTitle} detail={dc.emptyDetail} />
      )}
    </Card>
  );
}
