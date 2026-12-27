import { useEffect, useMemo, useState } from 'react';
import { getSeries } from '../../api/series';
import { CapMeter } from '../ui/Bars';
import { LoadError, Skeleton } from '../ui/Page';
import { ColumnChart, formatMoney, formatPercentWhole } from '../viz';
import { shortDay } from './budgetForecast';
import { formatCapMoney, usedPercent } from './budgetsUtils';

export interface SpendTrend {
  /** YYYY-MM-DD. */
  days: readonly string[];
  values: readonly number[];
  projectedEndUsd?: number | null;
}

const HEIGHT = 116;

/** Spend per day of one budget, small enough for the top of a drawer. */
export function SpendTrendChart({
  trend,
  name,
  dailyLimitUsd = null,
}: {
  trend: SpendTrend;
  name: string;
  dailyLimitUsd?: number | null;
}) {
  const { x, titles, weekends } = useMemo(
    () => ({
      x: trend.days.map((d) => String(Number(d.slice(8)))),
      titles: trend.days.map(shortDay),
      weekends: trend.days.flatMap((d, i) => ([0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()) ? [i] : [])),
    }),
    [trend.days],
  );
  if (!trend.values.some((v) => v > 0)) {
    return <p className="grid place-items-center rounded-xl bg-well/60 py-6 text-small text-muted">No spend recorded this month</p>;
  }
  const hasDailyRef =
    typeof dailyLimitUsd === 'number' && Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0;
  return (
    <ColumnChart
      label={`${name}, spend per day this month`}
      height={HEIGHT}
      x={x}
      titles={titles}
      mutedIndexes={weekends}
      referenceLine={
        hasDailyRef
          ? {
              value: dailyLimitUsd!,
              label: `Daily ${formatCapMoney(dailyLimitUsd)}`,
              color: 'var(--hot-fill)',
            }
          : undefined
      }
      series={[{ id: 'spend', label: 'Spend', values: trend.values, color: 'var(--viz-1)' }]}
    />
  );
}

/** The same chart for a person, loaded when their drawer opens. */
export function PersonSpendChart({
  userId,
  name,
  version = 0,
  dailyLimitUsd = null,
}: {
  userId: string;
  name: string;
  version?: number;
  dailyLimitUsd?: number | null;
}) {
  const [trend, setTrend] = useState<SpendTrend | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setTrend(null);
    setError(null);
    getSeries(['spend_by_person'], { range: 'mtd', userIds: [userId] }, controller.signal)
      .then((res) => setTrend({ days: res.days, values: res.spendByPerson?.[0]?.values ?? [] }))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Try again in a moment.');
      });
    return () => controller.abort();
  }, [userId, version, tries]);

  if (error) return <LoadError what="Spend by day" detail={error} onRetry={() => setTries((n) => n + 1)} />;
  if (!trend) return <Skeleton className="h-[116px] w-full" />;
  return <SpendTrendChart trend={trend} name={name} dailyLimitUsd={dailyLimitUsd} />;
}

/** What was spent of a cap, with the day-by-day chart under it. Opens every drawer about one person. */
export function PersonSpendSummary({
  user,
}: {
  user: {
    userId: string;
    displayName: string;
    monthlySpendUsd: number;
    effectiveLimitUsd: number;
    monthlyUncapped?: boolean;
    utilizationPct: number;
    policy: { monthlyUncapped?: boolean; alertPct1: number; downgradePct: number };
  };
}) {
  const uncapped = Boolean(user.monthlyUncapped || user.policy.monthlyUncapped);
  return (
    <section data-testid="person-spend-summary" aria-label={`Monthly spend for ${user.displayName}`} className="rounded-2xl border border-line bg-paper/60 p-4">
      <div className="flex items-baseline justify-between gap-3">
        <p>
          <span className="font-mono-tabular text-title font-semibold text-ink">{formatMoney(user.monthlySpendUsd)}</span>
          <span className="ml-1.5 text-small text-muted">this month</span>
        </p>
        <p className="text-small text-mid">{uncapped ? 'Uncapped' : `${formatPercentWhole(usedPercent(user))} of ${formatCapMoney(user.effectiveLimitUsd)}`}</p>
      </div>
      <CapMeter
        className="mt-2.5 mb-4"
        usedPct={uncapped ? null : usedPercent(user)}
        thresholds={{ warn: user.policy.alertPct1, cheaper: user.policy.downgradePct }}
        label={user.displayName}
      />
      <PersonSpendChart userId={user.userId} name={user.displayName} />
    </section>
  );
}
