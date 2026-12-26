import { TrendingUp } from 'lucide-react';
import type { PortalRunningTotalSeries } from '@agy/shared';
import type { PortalMeResponse } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { RunningTotal, type VizTable } from '../viz';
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

/** Personal cumulative burn curve approaching the cheaper-model threshold and monthly cap. */
export function MyRunningTotalCard({
  runningTotal,
  periodRange,
  periodLabel,
  policy,
  format,
}: {
  runningTotal: PortalRunningTotalSeries | undefined;
  periodRange: string;
  periodLabel: string;
  policy: PortalMeResponse['user']['policy'] | undefined;
  copy: PortalCopy;
  format: MyFormat;
}) {
  const dc = getPortalDeepDiveCopy(format.locale).runningTotal;
  const vm = computeRunningTotalViewModel({ runningTotal, periodRange, policy });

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
