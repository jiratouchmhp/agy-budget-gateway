import { useMemo, useState } from 'react';
import type { CompareScopesResponse, HierarchyTreeResponse } from '@agy/shared';
import { Layers, TrendingDown, TrendingUp } from 'lucide-react';
import { getDeepDiveCompare } from '../../api/deepDive';
import { getTelemetryUnavailableState, type TelemetryHealthLike } from '../costs/costsUtils';
import { UsageUnavailableBanner } from '../costs/parts';
import { formatMonthAndYear } from '../finops/finopsFormat';
import { Figure, Loaded } from '../finops/parts';
import { useRequest } from '../finops/useRequest';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { SERIES_COLORS, colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { StackedAreaChart, formatMoney, formatPercentWhole, type StackedAreaSeries } from '../viz';
import type { CostCentre } from './costCentres';

export type HistoryMonths = '6' | '12';
export type HistoryUnit = 'usd' | 'pct';

export interface ScopeMomStat {
  id: string;
  label: string;
  costCenter: string | null;
  color: string;
  latestUsd: number;
  prevUsd: number;
  deltaUsd: number;
  deltaPct: number | null;
  totalUsd: number;
}

export interface MonthlyChargebackHistory {
  monthKeys: string[];
  labels: string[];
  titles: string[];
  series: StackedAreaSeries[];
  monthTotals: number[];
  totalSpendUsd: number;
  avgMonthlyUsd: number;
  lastIsPartial: boolean;
  overallMom: {
    latestLabel: string;
    prevLabel: string;
    latestUsd: number;
    prevUsd: number;
    deltaUsd: number;
    deltaPct: number | null;
  } | null;
  scopeStats: ScopeMomStat[];
}

function shortMonthLabel(ym: string, multiYear: boolean): string {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return ym;
  const d = new Date(Date.UTC(y, m - 1, 1));
  return multiYear
    ? d.toLocaleDateString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' })
    : d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
}

/**
 * Aggregates `CompareScopesResponse` into aligned monthly buckets (supporting both
 * `YYYY-MM` BigQuery monthly keys and `YYYY-MM-DD` SQLite/Postgres daily keys).
 */
export function buildMonthlyChargebackHistory(
  data: CompareScopesResponse,
  months: 6 | 12,
  options?: {
    currentMonth?: string;
    costCenterByScopeId?: ReadonlyMap<string, string | null>;
    colorFamily?: 'unit' | 'team';
  },
): MonthlyChargebackHistory {
  const monthIndex = new Map<string, number[]>();
  data.days.forEach((dayKey, i) => {
    const ym = dayKey.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const list = monthIndex.get(ym);
    if (list) list.push(i);
    else monthIndex.set(ym, [i]);
  });

  const sortedMonths = Array.from(monthIndex.keys()).sort();
  const monthKeys = sortedMonths.slice(-months);
  const years = new Set(monthKeys.map((ym) => ym.slice(0, 4)));
  const multiYear = years.size > 1;
  const labels = monthKeys.map((ym) => shortMonthLabel(ym, multiYear));
  const titles = monthKeys.map((ym) => formatMonthAndYear(ym));

  const scorecardById = new Map(data.scorecards.map((s) => [s.scopeId, s]));
  const colorFamily = options?.colorFamily ?? 'unit';

  const rawSeries = data.series.map((s, idx) => {
    const values = monthKeys.map((ym) => {
      const indices = monthIndex.get(ym) ?? [];
      let sum = 0;
      for (const i of indices) {
        const v = s.dailyUsd[i];
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += v;
      }
      return Number(sum.toFixed(4));
    });
    const totalUsd = values.reduce((acc, v) => acc + v, 0);
    const costCenter =
      options?.costCenterByScopeId?.get(s.scopeId) ??
      scorecardById.get(s.scopeId)?.costCenter ??
      null;
    const label = s.scopeName || costCenter || s.scopeId;
    const color = colorFor(colorFamily, s.scopeId) || SERIES_COLORS[idx % SERIES_COLORS.length];
    return {
      id: s.scopeId,
      label,
      costCenter,
      color,
      values,
      totalUsd,
    };
  });

  // Order largest total spend first so the dominant cost center anchors the stacked area cleanly.
  const ordered = rawSeries.sort((a, b) => b.totalUsd - a.totalUsd || a.label.localeCompare(b.label));
  const nonZeroOrAll = ordered.some((s) => s.totalUsd > 0)
    ? ordered.filter((s) => s.totalUsd > 0)
    : ordered;

  const series: StackedAreaSeries[] = nonZeroOrAll.map((s) => ({
    id: s.id,
    label: s.label,
    values: s.values,
    color: s.color,
  }));

  const monthTotals = monthKeys.map((_, mIdx) =>
    nonZeroOrAll.reduce((sum, s) => sum + (s.values[mIdx] ?? 0), 0),
  );
  const totalSpendUsd = monthTotals.reduce((sum, v) => sum + v, 0);
  const activeMonthCount = Math.max(1, monthTotals.filter((v) => v > 0).length);
  const avgMonthlyUsd = totalSpendUsd / activeMonthCount;

  const lastYm = monthKeys[monthKeys.length - 1] ?? '';
  const lastIsPartial = Boolean(options?.currentMonth && lastYm === options.currentMonth);

  const lastIdx = monthKeys.length - 1;
  const overallMom =
    lastIdx >= 1
      ? (() => {
          const latestUsd = monthTotals[lastIdx] ?? 0;
          const prevUsd = monthTotals[lastIdx - 1] ?? 0;
          const deltaUsd = latestUsd - prevUsd;
          const deltaPct = prevUsd > 0.005 ? (deltaUsd / prevUsd) * 100 : null;
          return {
            latestLabel: labels[lastIdx] ?? lastYm,
            prevLabel: labels[lastIdx - 1] ?? monthKeys[lastIdx - 1],
            latestUsd,
            prevUsd,
            deltaUsd,
            deltaPct,
          };
        })()
      : null;

  const scopeStats: ScopeMomStat[] = nonZeroOrAll.map((s) => {
    const latestUsd = lastIdx >= 0 ? (s.values[lastIdx] ?? 0) : 0;
    const prevUsd = lastIdx >= 1 ? (s.values[lastIdx - 1] ?? 0) : 0;
    const deltaUsd = latestUsd - prevUsd;
    const deltaPct = prevUsd > 0.005 ? (deltaUsd / prevUsd) * 100 : null;
    return {
      id: s.id,
      label: s.label,
      costCenter: s.costCenter,
      color: s.color,
      latestUsd,
      prevUsd,
      deltaUsd,
      deltaPct,
      totalUsd: s.totalUsd,
    };
  });

  return {
    monthKeys,
    labels,
    titles,
    series,
    monthTotals,
    totalSpendUsd,
    avgMonthlyUsd,
    lastIsPartial,
    overallMom,
    scopeStats,
  };
}

function formatMomChip(deltaUsd: number, deltaPct: number | null, latestUsd: number): {
  label: string;
  tone: 'good' | 'warn' | 'hot' | 'plain';
  icon?: typeof TrendingUp;
} {
  if (deltaPct === null) {
    if (latestUsd > 0.005) return { label: 'New', tone: 'plain' };
    return { label: '0%', tone: 'plain' };
  }
  const rounded = Math.round(deltaPct * 10) / 10;
  if (Math.abs(rounded) < 0.5) return { label: 'No change', tone: 'plain' };
  const sign = rounded > 0 ? '+' : '−';
  const text = `${sign}${Math.abs(rounded).toFixed(Math.abs(rounded) >= 10 ? 0 : 1)}%`;
  if (deltaUsd > 0) {
    return { label: text, tone: rounded >= 20 ? 'hot' : 'warn', icon: TrendingUp };
  }
  return { label: text, tone: 'good', icon: TrendingDown };
}

interface ChargebackHistoryCardProps {
  target: { scopeType: 'org' | 'bu' | 'team'; scopeId: string };
  tree: HierarchyTreeResponse | null;
  rows: readonly CostCentre[];
  currentMonth: string;
}

/** 6- or 12-month stacked chargeback history across top cost centers / units with $ vs % and MoM variance badges. */
export function ChargebackHistoryCard({
  target,
  tree,
  rows,
  currentMonth,
}: ChargebackHistoryCardProps) {
  useColorVersion();
  const [months, setMonths] = useState<HistoryMonths>('6');
  const [unit, setUnit] = useState<HistoryUnit>('usd');

  const compareTarget = useMemo<{ scopeType: 'bu' | 'team'; scopeIds: string[] }>(() => {
    const bus = tree?.organizations[0]?.businessUnits ?? [];
    if (target.scopeType === 'team') {
      return { scopeType: 'team', scopeIds: [target.scopeId] };
    }
    if (target.scopeType === 'bu') {
      const bu = bus.find((b) => b.buId === target.scopeId);
      const activeTeams = (bu?.teams ?? [])
        .filter((t) => t.active)
        .sort((a, b) => b.monthlySpendUsd - a.monthlySpendUsd)
        .slice(0, 6);
      if (activeTeams.length > 0) {
        return { scopeType: 'team', scopeIds: activeTeams.map((t) => t.teamId) };
      }
      return { scopeType: 'bu', scopeIds: [target.scopeId] };
    }
    // Org scope: pick up to 6 top business units (prioritizing current statement spend, then remaining active units).
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    const addId = (id: string) => {
      if (!id || seen.has(id) || orderedIds.length >= 6) return;
      seen.add(id);
      orderedIds.push(id);
    };
    const sortedRows = [...rows].sort((a, b) => b.spentUsd - a.spentUsd);
    for (const r of sortedRows) {
      for (const buId of r.row.buIds) addId(buId);
    }
    for (const bu of bus.filter((b) => b.active).sort((a, b) => b.monthlySpendUsd - a.monthlySpendUsd)) {
      addId(bu.buId);
    }
    return { scopeType: 'bu', scopeIds: orderedIds };
  }, [target, tree, rows]);

  const costCenterByScopeId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const bu of tree?.organizations[0]?.businessUnits ?? []) {
      map.set(bu.buId, bu.costCenter && bu.costCenter !== 'UNASSIGNED' ? bu.costCenter : null);
    }
    return map;
  }, [tree]);

  const requestKey =
    compareTarget.scopeIds.length > 0
      ? JSON.stringify({
          scopeType: compareTarget.scopeType,
          scopeIds: compareTarget.scopeIds,
          months: Number(months),
        })
      : null;

  const request = useRequest(requestKey, (signal) =>
    getDeepDiveCompare(
      {
        scopeType: compareTarget.scopeType,
        scopeIds: compareTarget.scopeIds,
        months: Number(months),
      },
      { signal },
    ),
  );

  const historyHealth = getTelemetryUnavailableState(request.data as TelemetryHealthLike | null);

  const history = useMemo(
    () =>
      request.data
        ? buildMonthlyChargebackHistory(request.data, Number(months) as 6 | 12, {
            currentMonth,
            costCenterByScopeId,
            colorFamily: compareTarget.scopeType === 'bu' ? 'unit' : 'team',
          })
        : null,
    [request.data, months, currentMonth, costCenterByScopeId, compareTarget.scopeType],
  );

  const finding = useMemo(() => {
    if (historyHealth.unavailable || !history || history.totalSpendUsd <= 0) return null;
    const mom = history.overallMom;
    if (mom && mom.deltaPct !== null) {
      const dir = mom.deltaUsd >= 0 ? 'up' : 'down';
      const pct = Math.abs(mom.deltaPct).toFixed(Math.abs(mom.deltaPct) >= 10 ? 0 : 1);
      return `**${formatMoney(history.totalSpendUsd)}** across the last ${months} months; ${mom.latestLabel}${history.lastIsPartial ? ' (in progress)' : ''} is **${dir} ${pct}%** vs. ${mom.prevLabel}.`;
    }
    return `**${formatMoney(history.totalSpendUsd)}** billed across the last ${months} months (**${formatMoney(history.avgMonthlyUsd)}** monthly average).`;
  }, [historyHealth.unavailable, history, months]);

  return (
    <Card
      span={12}
      icon={Layers}
      title="Chargeback history"
      finding={finding}
      info="Monthly chargeback spend across top business units or teams. Switch between dollar totals and 100% share, or select a series in the legend to isolate it."
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label="History window"
            value={months}
            onChange={setMonths}
            testId="chargeback-history-months"
            options={[
              { id: '6', label: '6m', testId: 'chargeback-history-6m' },
              { id: '12', label: '12m', testId: 'chargeback-history-12m' },
            ]}
          />
          <Segmented
            label="Chart unit"
            value={unit}
            onChange={setUnit}
            testId="chargeback-history-unit"
            options={[
              { id: 'usd', label: '$', testId: 'chargeback-history-usd' },
              { id: 'pct', label: '%', testId: 'chargeback-history-pct' },
            ]}
          />
        </div>
      }
      testId="chargeback-history-card"
    >
      <div className={request.loading && request.data ? 'opacity-65 transition-opacity' : 'transition-opacity'}>
        {compareTarget.scopeIds.length === 0 ? (
          <EmptyArt
            size="sm"
            title="No multi-month spend history yet"
            detail="Monthly chargeback trends appear here as billing periods accumulate."
          />
        ) : historyHealth.unavailable ? (
          <UsageUnavailableBanner
            title={historyHealth.title}
            detail={historyHealth.detail}
            onRetry={request.reload}
            testId="chargeback-history-unavailable"
          />
        ) : (
        <Loaded request={request} what="Chargeback history" height={276}>
          {() => {
            if (!history || history.monthKeys.length === 0 || history.totalSpendUsd <= 0) {
              return (
                <EmptyArt
                  size="sm"
                  title="No multi-month spend history yet"
                  detail="Monthly chargeback trends appear here as billing periods accumulate."
                />
              );
            }

            const overallChip = history.overallMom
              ? formatMomChip(
                  history.overallMom.deltaUsd,
                  history.overallMom.deltaPct,
                  history.overallMom.latestUsd,
                )
              : null;

            return (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <Figure
                    label={`${months}-month total`}
                    value={formatMoney(history.totalSpendUsd)}
                    note={`${history.monthKeys.length} billing ${history.monthKeys.length === 1 ? 'month' : 'months'}`}
                  />
                  <Figure
                    label="Monthly average"
                    value={formatMoney(history.avgMonthlyUsd)}
                    note="Active months in window"
                  />
                  <div className="min-w-0 rounded-xl bg-well/70 px-3.5 py-3">
                    <p className="text-caption text-mid">
                      Month-over-month change{history.lastIsPartial ? ' (in progress)' : ''}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      {overallChip ? (
                        <Chip tone={overallChip.tone} icon={overallChip.icon}>
                          {overallChip.label}
                        </Chip>
                      ) : (
                        <span className="font-mono-tabular text-title font-semibold text-secondary-ink">—</span>
                      )}
                      {history.overallMom ? (
                        <span className="font-mono-tabular text-small font-medium text-ink">
                          {history.overallMom.deltaUsd >= 0 ? '+' : '−'}
                          {formatMoney(Math.abs(history.overallMom.deltaUsd))}
                        </span>
                      ) : null}
                    </div>
                    {history.overallMom ? (
                      <p className="mt-0.5 text-caption text-muted">
                        {history.overallMom.latestLabel} vs. {history.overallMom.prevLabel}
                      </p>
                    ) : null}
                  </div>
                </div>

                <StackedAreaChart
                  label={`${months}-month chargeback spend history by ${compareTarget.scopeType === 'bu' ? 'cost center' : 'team'}`}
                  x={history.labels}
                  titles={history.titles}
                  series={history.series}
                  normalized={unit === 'pct'}
                  formatValue={formatMoney}
                  todayIsPartial={history.lastIsPartial}
                />

                {history.scopeStats.length > 0 ? (
                  <div
                    data-testid="chargeback-mom-badges"
                    className="grid grid-cols-1 gap-2 border-t border-line pt-3.5 sm:grid-cols-2 lg:grid-cols-3"
                  >
                    {history.scopeStats.map((stat) => {
                      const chip = formatMomChip(stat.deltaUsd, stat.deltaPct, stat.latestUsd);
                      const sharePct =
                        history.totalSpendUsd > 0
                          ? (100 * stat.totalUsd) / history.totalSpendUsd
                          : 0;
                      return (
                        <div
                          key={stat.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-line bg-paper/60 px-3 py-2"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden="true"
                              style={{ background: stat.color }}
                              className="size-2.5 shrink-0 rounded-[3px]"
                            />
                            <div className="min-w-0">
                              <p className="truncate text-small font-semibold text-ink" title={stat.label}>
                                {stat.label}
                              </p>
                              <p className="truncate text-caption text-muted">
                                {stat.costCenter ? `${stat.costCenter} · ` : ''}
                                {formatMoney(stat.latestUsd)} · {formatPercentWhole(sharePct)} share
                              </p>
                            </div>
                          </div>
                          <Chip tone={chip.tone} icon={chip.icon}>
                            {chip.label}
                          </Chip>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          }}
        </Loaded>
        )}
      </div>
    </Card>
  );
}
