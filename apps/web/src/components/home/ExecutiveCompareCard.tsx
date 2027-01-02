import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  BarChart3,
  Check,
  Info,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type {
  CohortRetentionResponse,
  CompareScopeScorecard,
  CompareScopesResponse,
  DailyUsagePoint,
  HierarchyTreeResponse,
  HomeSummaryResponse,
} from '@agy/shared';
import { getUsageAnalytics, type ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { getDeepDiveCohorts, getDeepDiveCompare } from '../../api/deepDive';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { useSession } from '../../session';
import { getTelemetryUnavailableState } from '../costs/costsUtils';
import { UsageUnavailableBanner } from '../costs/parts';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { SERIES_COLORS, colorFor, useColorVersion } from '../ui/colors';
import { CountUp } from '../ui/CountUp';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import {
  DualAxisChart,
  TrendChart,
  formatCount,
  formatMoney,
  formatMoneyShort,
  type TrendSeries,
  type VizTable,
} from '../viz';
import { shortDay } from './days';
import { useLoad } from '../ui/useLoad';

export type ExecutiveViewMode = '6m' | '12m' | 'compare';
export type CompareWindow = 'mtd' | '30d' | '6m' | '12m';
export type ScorecardSortKey =
  | 'spend'
  | 'budget'
  | 'pace'
  | 'cache'
  | 'adoption'
  | 'perDev'
  | 'error';

const MAX_COMPARE_SCOPES = 4;
const YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface MonthlyUsageRow extends DailyUsagePoint {
  month: string;
  activeUsersCount?: number;
}

export type UsageWithMonthlySeries = ExtendedTokenUsageAnalyticsResponse & {
  monthlySeries?: MonthlyUsageRow[];
};

export interface TrajectoryMonthPoint {
  month: string;
  shortLabel: string;
  fullLabel: string;
  spendUsd: number;
  activeDevelopers: number;
  activeDays: number;
  requestCount: number;
  isCurrentPartial: boolean;
}

export interface TrajectoryExecutiveMetrics {
  annualizedRunRateUsd: number;
  runRateBasis: string;
  momDeltaPct: number | null;
  momBasis: string;
  windowTotalUsd: number;
  avgMonthlyUsd: number;
  latestActiveCount: number;
  peakActiveCount: number;
  spendPerActiveDevUsd: number | null;
}

export interface CompareCandidate {
  id: string;
  name: string;
  spendUsd: number;
  costCenter: string | null;
}

export interface CompareChartData {
  x: string[];
  series: TrendSeries[];
  table: VizTable;
  isMonthly: boolean;
}

export interface ScorecardPaceMetrics {
  budgetPct: number | null;
  paceRatio: number | null;
  budgetTone: Tone;
  paceTone: Tone;
}

interface TrajectoryBundle {
  usage: UsageWithMonthlySeries;
  cohorts: CohortRetentionResponse | null;
}

function addMonthsYm(ym: string, offset: number): string {
  const [y, m] = ym.split('-').map(Number);
  const total = y * 12 + (m - 1) + offset;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

export function formatMonthShort(ym: string, showYear: boolean): string {
  if (!YM_RE.test(ym)) return ym;
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  const mon = dt.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  return showYear ? `${mon} '${String(y).slice(-2)}` : mon;
}

export function formatMonthFull(ym: string): string {
  if (!YM_RE.test(ym)) return ym;
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function formatMonthAxisLabels(months: readonly string[]): string[] {
  const years = new Set(months.map((m) => m.slice(0, 4)));
  const multiYear = years.size > 1;
  return months.map((m, i) => formatMonthShort(m, multiYear && (i === 0 || m.endsWith('-01'))));
}

/**
 * Derives exact distinct monthly active developers from disjoint monthly cohort buckets
 * (`sum_{cohort <= M} cohort.activeCounts[M - cohort]`) with end-of-month rolling MAU fallback.
 */
export function extractMonthlyActiveDevelopers(
  cohorts: CohortRetentionResponse | null,
): Map<string, number> {
  const exact = new Map<string, number>();
  if (!cohorts) return exact;

  if (cohorts.granularity === 'month' && cohorts.cohorts.length > 0) {
    for (const row of cohorts.cohorts) {
      if (!YM_RE.test(row.cohortKey)) continue;
      row.activeCounts.forEach((cnt, offset) => {
        if (!Number.isFinite(cnt) || cnt < 0) return;
        const targetYm = addMonthsYm(row.cohortKey, offset);
        exact.set(targetYm, (exact.get(targetYm) ?? 0) + cnt);
      });
    }
  }

  if (exact.size === 0 && cohorts.stickiness.length > 0) {
    for (const pt of cohorts.stickiness) {
      const ym = pt.date.slice(0, 7);
      if (YM_RE.test(ym) && Number.isFinite(pt.mau)) {
        // Stickiness is chronological, so the latest point in each month represents month-end MAU.
        exact.set(ym, Math.max(0, Math.round(pt.mau)));
      }
    }
  }

  return exact;
}

/**
 * Assembles the 6m or 12m executive trajectory series from live `/api/v1/analytics/usage`
 * and `/api/v1/analytics/deep-dive/cohorts` responses.
 */
export function buildTrajectoryMonths(
  usage: UsageWithMonthlySeries,
  cohorts: CohortRetentionResponse | null,
  home: HomeSummaryResponse,
  windowSize: 6 | 12,
): TrajectoryMonthPoint[] {
  const activeDaysByMonth = new Map<string, number>();
  const dailyFallback = new Map<string, { spendUsd: number; requestCount: number }>();

  for (const day of usage.dailySeries ?? []) {
    const ym = day.date.slice(0, 7);
    if (!YM_RE.test(ym)) continue;
    const prev = dailyFallback.get(ym) ?? { spendUsd: 0, requestCount: 0 };
    prev.spendUsd += Number.isFinite(day.totalUsd) ? day.totalUsd : 0;
    prev.requestCount += Number.isFinite(day.requestCount) ? day.requestCount : 0;
    dailyFallback.set(ym, prev);
    if (day.requestCount > 0 || day.totalUsd > 0) {
      activeDaysByMonth.set(ym, (activeDaysByMonth.get(ym) ?? 0) + 1);
    }
  }

  const cohortActiveMap = extractMonthlyActiveDevelopers(cohorts);
  const rawMonths: Array<{
    month: string;
    spendUsd: number;
    requestCount: number;
    apiActiveUsers?: number;
  }> =
    usage.monthlySeries && usage.monthlySeries.length > 0
      ? usage.monthlySeries.map((m) => ({
          month: m.month,
          spendUsd: Number.isFinite(m.totalUsd) ? m.totalUsd : 0,
          requestCount: Number.isFinite(m.requestCount) ? m.requestCount : 0,
          apiActiveUsers:
            typeof m.activeUsersCount === 'number' && Number.isFinite(m.activeUsersCount)
              ? m.activeUsersCount
              : undefined,
        }))
      : [...dailyFallback.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([month, agg]) => ({
            month,
            spendUsd: agg.spendUsd,
            requestCount: agg.requestCount,
          }));

  const selectedMonth = YM_RE.test(home.billingMonth) ? home.billingMonth : null;
  const eligibleMonths = selectedMonth
    ? rawMonths.filter((m) => !YM_RE.test(m.month) || m.month <= selectedMonth)
    : rawMonths;
  const sliced = eligibleMonths.slice(-windowSize);
  const shortLabels = formatMonthAxisLabels(sliced.map((m) => m.month));

  return sliced.map((row, idx) => {
    const isCurrentPartial = !home.isPastMonth && row.month === home.billingMonth;
    const activeDevelopers =
      row.apiActiveUsers !== undefined
        ? row.apiActiveUsers
        : cohortActiveMap.has(row.month)
          ? cohortActiveMap.get(row.month)!
          : isCurrentPartial
            ? home.adoption.activeUsersMonthCount
            : 0;
    const activeDays = activeDaysByMonth.get(row.month) ?? 0;
    const baseFull = formatMonthFull(row.month);
    return {
      month: row.month,
      shortLabel: shortLabels[idx],
      fullLabel: isCurrentPartial ? `${baseFull} (month to date)` : baseFull,
      spendUsd: row.spendUsd,
      activeDevelopers,
      activeDays,
      requestCount: row.requestCount,
      isCurrentPartial,
    };
  });
}

/**
 * Computes honest executive run-rate and MoM pace without letting an early partial month
 * produce a misleading negative drop.
 */
export function computeTrajectoryMetrics(
  points: readonly TrajectoryMonthPoint[],
  home: HomeSummaryResponse,
  isPerson: boolean,
): TrajectoryExecutiveMetrics {
  const n = points.length;
  const windowTotalUsd = points.reduce((sum, p) => sum + p.spendUsd, 0);
  const activeSpendMonths = points.filter((p) => p.spendUsd > 0).length;
  const avgMonthlyUsd = activeSpendMonths > 0 ? windowTotalUsd / activeSpendMonths : 0;

  const latest = n > 0 ? points[n - 1] : null;
  const prev = n > 1 ? points[n - 2] : null;
  const priorPrev = n > 2 ? points[n - 3] : null;

  const activeSeries = points.map((p) => (isPerson ? p.activeDays : p.activeDevelopers));
  const latestActiveCount = latest ? (isPerson ? latest.activeDays : latest.activeDevelopers) : 0;
  const peakActiveCount = activeSeries.length > 0 ? Math.max(...activeSeries) : 0;

  // Annualized run-rate: prefer server's month-end projection when in-progress; else latest full month.
  let annualizedRunRateUsd = 0;
  let runRateBasis = 'No spend yet';
  if (latest?.isCurrentPartial && home.forecast.projectedEndUsd > 0) {
    annualizedRunRateUsd = home.forecast.projectedEndUsd * 12;
    runRateBasis = 'Projected month end × 12';
  } else if (prev && latest?.isCurrentPartial && prev.spendUsd > 0) {
    annualizedRunRateUsd = prev.spendUsd * 12;
    runRateBasis = `${formatMonthShort(prev.month, false)} full month × 12`;
  } else if (latest && latest.spendUsd > 0) {
    annualizedRunRateUsd = latest.spendUsd * 12;
    runRateBasis = latest.isCurrentPartial ? 'Month-to-date × 12' : `${formatMonthShort(latest.month, false)} × 12`;
  } else if (activeSpendMonths > 0) {
    const lastNonZero = [...points].reverse().find((p) => p.spendUsd > 0);
    if (lastNonZero) {
      annualizedRunRateUsd = lastNonZero.spendUsd * 12;
      runRateBasis = `${formatMonthShort(lastNonZero.month, false)} × 12`;
    }
  }

  // MoM pace: compare full-month equivalents so day-3 MTD does not read as -90%.
  let momDeltaPct: number | null = null;
  let momBasis = 'Needs 2 active months';
  if (latest?.isCurrentPartial) {
    if (home.forecast.projectedEndUsd > 0 && prev && prev.spendUsd > 0) {
      momDeltaPct = ((home.forecast.projectedEndUsd - prev.spendUsd) / prev.spendUsd) * 100;
      momBasis = `Projected vs ${formatMonthShort(prev.month, false)}`;
    } else if (home.changes.previousPeriodUsd > 0) {
      momDeltaPct = (home.changes.totalDeltaUsd / home.changes.previousPeriodUsd) * 100;
      momBasis = 'Month-to-date pace';
    } else if (prev && priorPrev && priorPrev.spendUsd > 0) {
      momDeltaPct = ((prev.spendUsd - priorPrev.spendUsd) / priorPrev.spendUsd) * 100;
      momBasis = `${formatMonthShort(prev.month, false)} vs ${formatMonthShort(priorPrev.month, false)}`;
    }
  } else if (latest && prev && prev.spendUsd > 0) {
    momDeltaPct = ((latest.spendUsd - prev.spendUsd) / prev.spendUsd) * 100;
    momBasis = `vs ${formatMonthShort(prev.month, false)}`;
  }

  const latestSpendForPerDev =
    latest?.isCurrentPartial && home.forecast.projectedEndUsd > 0
      ? home.forecast.projectedEndUsd
      : (latest?.spendUsd ?? 0);
  const spendPerActiveDevUsd =
    !isPerson && latestActiveCount > 0 && latestSpendForPerDev > 0
      ? latestSpendForPerDev / latestActiveCount
      : null;

  return {
    annualizedRunRateUsd,
    runRateBasis,
    momDeltaPct,
    momBasis,
    windowTotalUsd,
    avgMonthlyUsd,
    latestActiveCount,
    peakActiveCount,
    spendPerActiveDevUsd,
  };
}

/** Extracts child scopes eligible for side-by-side comparison from the hierarchy tree. */
export function resolveCompareCandidates(
  home: HomeSummaryResponse,
  tree: HierarchyTreeResponse | null,
): { scopeType: 'bu' | 'team' | null; candidates: CompareCandidate[] } {
  if (!tree) return { scopeType: null, candidates: [] };
  if (home.scope.scopeType === 'org') {
    const org = tree.organizations.find((o) => o.orgId === home.scope.scopeId) ?? tree.organizations[0];
    const candidates = (org?.businessUnits ?? [])
      .map((u) => ({
        id: u.buId,
        name: u.name,
        spendUsd: u.monthlySpendUsd ?? 0,
        costCenter: u.costCenter ?? null,
      }))
      .sort((a, b) => b.spendUsd - a.spendUsd || a.name.localeCompare(b.name));
    return { scopeType: 'bu', candidates };
  }
  if (home.scope.scopeType === 'bu') {
    const bu = tree.organizations
      .flatMap((o) => o.businessUnits)
      .find((u) => u.buId === home.scope.scopeId);
    const candidates = (bu?.teams ?? [])
      .map((t) => ({
        id: t.teamId,
        name: t.name,
        spendUsd: t.monthlySpendUsd ?? 0,
        costCenter: null,
      }))
      .sort((a, b) => b.spendUsd - a.spendUsd || a.name.localeCompare(b.name));
    return { scopeType: 'team', candidates };
  }
  return { scopeType: null, candidates: [] };
}

/**
 * Guarantees up to 4 compared scopes receive distinct colors while preserving each scope's
 * canonical console color whenever no collision occurs.
 */
export function assignDistinctCompareColors(
  scopeIds: readonly string[],
  family: 'unit' | 'team',
): Map<string, string> {
  const used = new Set<string>();
  const map = new Map<string, string>();
  for (const id of scopeIds) {
    const preferred = colorFor(family, id);
    if (!used.has(preferred)) {
      used.add(preferred);
      map.set(id, preferred);
      continue;
    }
    const fallback = SERIES_COLORS.find((c) => !used.has(c)) ?? preferred;
    used.add(fallback);
    map.set(id, fallback);
  }
  return map;
}

/**
 * Normalizes `CompareScopesResponse` into multi-line `TrendChart` series & numbers table.
 * Handles both BigQuery monthly buckets (`YYYY-MM`) and SQLite/Postgres daily buckets (`YYYY-MM-DD`).
 */
export function buildCompareChartData(
  compare: CompareScopesResponse,
  compareWindow: CompareWindow,
  colorMap: ReadonlyMap<string, string>,
): CompareChartData {
  const days = compare.days ?? [];
  const wantsMonthly =
    compareWindow === '6m' ||
    compareWindow === '12m' ||
    days.some((d) => YM_RE.test(d));

  if (!wantsMonthly) {
    const x = days.map((d) => (YM_RE.test(d) ? formatMonthShort(d, false) : shortDay(d)));
    const series: TrendSeries[] = compare.series.map((s, idx) => ({
      id: s.scopeId,
      label: s.scopeName,
      values: s.dailyUsd.slice(0, days.length),
      color: colorMap.get(s.scopeId) ?? SERIES_COLORS[idx % SERIES_COLORS.length],
    }));
    const table: VizTable = {
      columns: [
        { label: 'Day' },
        ...series.map((s) => ({ label: s.label, align: 'right' as const })),
      ],
      rows: x.map((dayLabel, i) => [
        dayLabel,
        ...series.map((s) => formatMoney(s.values[i] ?? 0)),
      ]),
    };
    return { x, series, table, isMonthly: false };
  }

  // Group daily or monthly buckets chronologically by YYYY-MM
  const monthOrder: string[] = [];
  const monthIndex = new Map<string, number>();
  for (const d of days) {
    const ym = d.slice(0, 7);
    if (!YM_RE.test(ym)) continue;
    if (!monthIndex.has(ym)) {
      monthIndex.set(ym, monthOrder.length);
      monthOrder.push(ym);
    }
  }

  const maxMonths = compareWindow === '6m' ? 6 : compareWindow === '12m' ? 12 : monthOrder.length;
  const startSlice = Math.max(0, monthOrder.length - maxMonths);
  const keptMonths = monthOrder.slice(startSlice);
  const x = formatMonthAxisLabels(keptMonths);

  const series: TrendSeries[] = compare.series.map((s, idx) => {
    const totals = new Array<number>(monthOrder.length).fill(0);
    days.forEach((d, dayIdx) => {
      const mIdx = monthIndex.get(d.slice(0, 7));
      if (mIdx !== undefined) {
        const val = s.dailyUsd[dayIdx] ?? 0;
        totals[mIdx] += Number.isFinite(val) ? val : 0;
      }
    });
    return {
      id: s.scopeId,
      label: s.scopeName,
      values: totals.slice(startSlice),
      color: colorMap.get(s.scopeId) ?? SERIES_COLORS[idx % SERIES_COLORS.length],
    };
  });

  const table: VizTable = {
    columns: [
      { label: 'Month' },
      ...series.map((s) => ({ label: s.label, align: 'right' as const })),
    ],
    rows: keptMonths.map((ym, i) => [
      formatMonthFull(ym),
      ...series.map((s) => formatMoney(s.values[i] ?? 0)),
    ]),
  };

  return { x, series, table, isMonthly: true };
}

/**
 * Computes Budget % and Pace Ratio for an Executive Scorecard row.
 * - `mtd`: Budget % = MTD utilization; Pace Ratio = Budget % / month elapsed %
 * - `30d`: Budget % = 30d spend / monthly cap; Pace Ratio = 30d spend / monthly cap
 * - `6m` / `12m`: Budget % = avg monthly spend / monthly cap; Pace Ratio = avg monthly spend / monthly cap
 */
export function computeScorecardPace(
  card: CompareScopeScorecard,
  compareWindow: CompareWindow,
  home: HomeSummaryResponse,
): ScorecardPaceMetrics {
  const cap = card.monthlyUncapped ? null : card.effectiveLimitUsd;
  if (cap === null || cap <= 0) {
    return { budgetPct: null, paceRatio: null, budgetTone: 'plain', paceTone: 'plain' };
  }

  let budgetPct: number;
  let paceRatio: number;

  if (compareWindow === 'mtd') {
    budgetPct =
      card.utilizationPct !== null && Number.isFinite(card.utilizationPct)
        ? card.utilizationPct
        : (card.totalUsd / cap) * 100;
    const elapsedPct = home.isPastMonth
      ? 100
      : (Math.max(1, home.forecast.daysElapsed) / Math.max(1, home.forecast.daysInMonth)) * 100;
    paceRatio = elapsedPct > 0 ? budgetPct / elapsedPct : 0;
  } else if (compareWindow === '30d') {
    budgetPct = (card.totalUsd / cap) * 100;
    paceRatio = card.totalUsd / cap;
  } else {
    const months = compareWindow === '6m' ? 6 : 12;
    const avgMonthly = card.totalUsd / months;
    budgetPct = (avgMonthly / cap) * 100;
    paceRatio = avgMonthly / cap;
  }

  const budgetTone: Tone =
    budgetPct >= 100 ? 'bad' : budgetPct >= 90 ? 'hot' : budgetPct >= 75 ? 'warn' : 'blue';
  const paceTone: Tone =
    paceRatio >= 1.2 ? 'bad' : paceRatio >= 1.05 ? 'warn' : paceRatio <= 0.9 ? 'good' : 'plain';

  return { budgetPct, paceRatio, budgetTone, paceTone };
}

function formatPctCompact(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '0%';
  if (v < 1) return '<1%';
  return v >= 100 ? `${Math.round(v)}%` : `${v.toFixed(1)}%`;
}

function formatSignedPct(v: number): string {
  if (Math.abs(v) < 0.05) return '0.0%';
  const sign = v > 0 ? '+' : '−';
  return `${sign}${Math.abs(v).toFixed(1)}%`;
}

const COMPARE_WINDOW_OPTIONS: ReadonlyArray<{ id: CompareWindow; label: string }> = [
  { id: 'mtd', label: 'Selected month' },
  { id: '30d', label: '30d' },
  { id: '6m', label: '6m' },
  { id: '12m', label: '12m' },
];

/**
 * Full-width executive analytics card on Home:
 * - 6m / 12m Executive Trajectory (`DualAxisChart`: monthly spend bars + active developers line,
 *   with annualized run-rate and MoM pace KPIs)
 * - Side-by-side Business Unit or Team comparison (up to 4 scopes, multi-line `TrendChart`, and
 *   clickable Executive Scorecard Table)
 */
export function ExecutiveCompareCard({ home }: { home: HomeSummaryResponse }) {
  const { tree } = useSession();
  useColorVersion();

  const isPerson = home.scope.scopeType === 'user';
  const { scopeType: compareScopeType, candidates } = useMemo(
    () => resolveCompareCandidates(home, tree),
    [home, tree],
  );
  const canCompare = compareScopeType !== null && candidates.length >= 2;
  const compareLabel = compareScopeType === 'team' ? 'Compare teams' : 'Compare business units';
  const unitNounPlural = compareScopeType === 'team' ? 'teams' : 'business units';
  const unitNounSingular = compareScopeType === 'team' ? 'team' : 'business unit';

  const [mode, setMode] = useState<ExecutiveViewMode>('6m');
  const [compareWindow, setCompareWindow] = useState<CompareWindow>('mtd');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [pickerQuery, setPickerQuery] = useState('');
  const [sortKey, setSortKey] = useState<ScorecardSortKey>('spend');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const scopeSignature = `${home.scope.scopeType}:${home.scope.scopeId}`;
  const candidateIdsKey = candidates.map((c) => c.id).join(',');

  // Reset invalid compare mode when switching to a scope without >=2 child scopes.
  useEffect(() => {
    if (!canCompare && mode === 'compare') {
      setMode('6m');
    }
  }, [canCompare, mode]);

  // Keep selected comparison IDs synced with the active scope's candidates (auto-pick top 4 by spend).
  const validCandidateIds = useMemo(() => new Set(candidates.map((c) => c.id)), [candidates]);
  const activeCompareIds = useMemo(() => {
    if (!canCompare) return [];
    const validSelected = selectedIds
      .filter((id) => validCandidateIds.has(id))
      .slice(0, MAX_COMPARE_SCOPES);
    return validSelected.length > 0
      ? validSelected
      : candidates.slice(0, MAX_COMPARE_SCOPES).map((c) => c.id);
  }, [canCompare, selectedIds, validCandidateIds, candidates]);

  useEffect(() => {
    setPickerQuery('');
    if (!canCompare) {
      setSelectedIds([]);
      return;
    }
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => validCandidateIds.has(id)).slice(0, MAX_COMPARE_SCOPES);
      if (kept.length >= 1) return kept;
      return candidates.slice(0, MAX_COMPARE_SCOPES).map((c) => c.id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeSignature, candidateIdsKey, canCompare]);

  // Load 12-month usage + monthly cohorts once per scope (6m/12m toggle slices client-side instantaneously).
  const trajectoryLoad = useLoad<TrajectoryBundle>(
    `exec-traj|${scopeSignature}`,
    async (signal) => {
      const params = {
        scopeType: home.scope.scopeType,
        scopeId: home.scope.scopeId,
        range: '12m' as const,
      };
      const [usage, cohorts] = await Promise.all([
        getUsageAnalytics(params, { signal }) as Promise<UsageWithMonthlySeries>,
        getDeepDiveCohorts({ ...params, granularity: 'month' }, signal).catch(() => null),
      ]);
      return { usage, cohorts };
    },
    'Multi-month executive trajectory could not be loaded.',
    true,
  );

  // Load multi-scope comparison only when Compare mode is active with >=1 selected child scope.
  const compareKey =
    mode === 'compare' && canCompare && compareScopeType && activeCompareIds.length > 0
      ? [
          'exec-cmp',
          compareScopeType,
          activeCompareIds.join(','),
          compareWindow,
          compareWindow === 'mtd' && home.isPastMonth ? home.billingMonth : '',
        ].join('|')
      : null;

  const compareLoad = useLoad<CompareScopesResponse>(
    compareKey,
    (signal) => {
      if (!compareScopeType) {
        return Promise.resolve({
          generatedAt: new Date().toISOString(),
          timezone: home.timezone,
          source: 'sql',
          range: 'mtd',
          month: null,
          sinceIso: new Date().toISOString(),
          days: [],
          scorecards: [],
          series: [],
        });
      }
      if (compareWindow === '6m' || compareWindow === '12m') {
        return getDeepDiveCompare(
          {
            scopeType: compareScopeType,
            scopeIds: activeCompareIds,
            months: compareWindow === '6m' ? 6 : 12,
          },
          signal,
        );
      }
      if (compareWindow === 'mtd') {
        return getDeepDiveCompare(
          {
            scopeType: compareScopeType,
            scopeIds: activeCompareIds,
            range: 'mtd',
            month: home.isPastMonth ? home.billingMonth : undefined,
          },
          signal,
        );
      }
      return getDeepDiveCompare(
        {
          scopeType: compareScopeType,
          scopeIds: activeCompareIds,
          range: '30d',
        },
        signal,
      );
    },
    `Comparison across ${unitNounPlural} could not be loaded.`,
    true,
  );

  const trajectoryWindow: 6 | 12 = mode === '12m' ? 12 : 6;
  const trajectoryHealth = useMemo(
    () => getTelemetryUnavailableState(trajectoryLoad.data?.usage),
    [trajectoryLoad.data?.usage],
  );
  const trajectoryPoints = useMemo(
    () =>
      trajectoryLoad.data
        ? buildTrajectoryMonths(
            trajectoryLoad.data.usage,
            trajectoryLoad.data.cohorts,
            home,
            trajectoryWindow,
          )
        : [],
    [trajectoryLoad.data, home, trajectoryWindow],
  );
  const trajectoryMetrics = useMemo(
    () => computeTrajectoryMetrics(trajectoryPoints, home, isPerson),
    [trajectoryPoints, home, isPerson],
  );

  const colorMap = useMemo(
    () =>
      assignDistinctCompareColors(
        activeCompareIds,
        compareScopeType === 'team' ? 'team' : 'unit',
      ),
    [activeCompareIds, compareScopeType],
  );

  const compareChart = useMemo(
    () =>
      compareLoad.data ? buildCompareChartData(compareLoad.data, compareWindow, colorMap) : null,
    [compareLoad.data, compareWindow, colorMap],
  );

  const enrichedScorecards = useMemo(() => {
    const cards = compareLoad.data?.scorecards ?? [];
    const rows = cards.map((card) => ({
      card,
      pace: computeScorecardPace(card, compareWindow, home),
    }));
    const dir = sortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const valOf = (item: (typeof rows)[number]): number => {
        switch (sortKey) {
          case 'spend':
            return item.card.totalUsd;
          case 'budget':
            return item.pace.budgetPct ?? -1;
          case 'pace':
            return item.pace.paceRatio ?? -1;
          case 'cache':
            return item.card.cacheHitRatePct;
          case 'adoption':
            return item.card.adoptionRatePct;
          case 'perDev':
            return item.card.avgCostPerActiveUserUsd;
          case 'error':
            return item.card.errorRatePct;
        }
      };
      return (valOf(a) - valOf(b)) * dir || a.card.scopeName.localeCompare(b.card.scopeName);
    });
    return rows;
  }, [compareLoad.data?.scorecards, compareWindow, home, sortKey, sortDir]);

  function toggleSort(key: ScorecardSortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  }

  function toggleCandidate(id: string) {
    setSelectedIds((prev) => {
      const base = prev.filter((item) => validCandidateIds.has(item)).slice(0, MAX_COMPARE_SCOPES);
      const current = base.length > 0 ? base : activeCompareIds;
      if (current.includes(id)) {
        if (current.length <= 1) return current;
        return current.filter((item) => item !== id);
      }
      if (current.length >= MAX_COMPARE_SCOPES) return current;
      return [...current, id];
    });
  }

  const modeOptions = useMemo(() => {
    const base: Array<{ id: ExecutiveViewMode; label: string; testId: string }> = [
      { id: '6m', label: '6m trajectory', testId: 'exec-mode-6m' },
      { id: '12m', label: '12m trajectory', testId: 'exec-mode-12m' },
    ];
    if (canCompare) {
      base.push({ id: 'compare', label: compareLabel, testId: 'exec-mode-compare' });
    }
    return base;
  }, [canCompare, compareLabel]);

  const filteredCandidates = useMemo(() => {
    const needle = pickerQuery.trim().toLowerCase();
    const list = needle
      ? candidates.filter(
          (c) =>
            c.name.toLowerCase().includes(needle) ||
            (c.costCenter?.toLowerCase().includes(needle) ?? false),
        )
      : candidates;
    // Keep selected scopes pinned at the front when browsing large directories.
    const selectedSet = new Set(activeCompareIds);
    return [...list].sort((a, b) => {
      const aSel = selectedSet.has(a.id) ? 0 : 1;
      const bSel = selectedSet.has(b.id) ? 0 : 1;
      return aSel - bSel;
    });
  }, [candidates, pickerQuery, activeCompareIds]);

  const cardFinding = useMemo(() => {
    if (mode === 'compare') {
      if (!compareLoad.data || compareLoad.data.scorecards.length === 0) {
        return `Select up to ${MAX_COMPARE_SCOPES} ${unitNounPlural} to compare spend trajectory and unit economics.`;
      }
      const leader = [...compareLoad.data.scorecards].sort((a, b) => b.totalUsd - a.totalUsd)[0];
      if (leader && leader.totalUsd > 0) {
        return `**${leader.scopeName}** leads selected ${unitNounPlural} at **${formatMoney(leader.totalUsd)}** (${leader.cacheHitRatePct.toFixed(1)}% cache hit, ${leader.adoptionRatePct.toFixed(0)}% adoption).`;
      }
      return `Comparing **${compareLoad.data.scorecards.length}** ${unitNounPlural} side by side.`;
    }
    if (!trajectoryHealth.unavailable && trajectoryMetrics.annualizedRunRateUsd > 0) {
      const paceText =
        trajectoryMetrics.momDeltaPct !== null
          ? `, ${formatSignedPct(trajectoryMetrics.momDeltaPct)} month-over-month (${trajectoryMetrics.momBasis.toLowerCase()})`
          : '';
      return `Annualized run-rate is **${formatMoney(trajectoryMetrics.annualizedRunRateUsd)}**${paceText}.`;
    }
    return `Monthly spend and ${isPerson ? 'active days' : 'active user'} trajectory over the last ${trajectoryWindow} months.`;
  }, [mode, compareLoad.data, unitNounPlural, trajectoryHealth.unavailable, trajectoryMetrics, isPerson, trajectoryWindow]);

  const showSingleScopeNote =
    tree !== null &&
    (home.scope.scopeType === 'org' || home.scope.scopeType === 'bu') &&
    candidates.length < 2;

  const hasTrajectoryData = trajectoryPoints.some(
    (p) => p.spendUsd > 0 || p.activeDevelopers > 0 || p.requestCount > 0,
  );
  const maxMonthlySpend = trajectoryPoints.reduce((m, p) => Math.max(m, p.spendUsd), 0);
  const monthlyCap = home.scope.monthlyUncapped ? null : home.scope.effectiveLimitUsd;
  const showCapLine =
    monthlyCap !== null &&
    monthlyCap > 0 &&
    (maxMonthlySpend === 0 || monthlyCap <= maxMonthlySpend * 4);

  const momTone: Tone =
    trajectoryMetrics.momDeltaPct === null
      ? 'plain'
      : trajectoryMetrics.momDeltaPct >= 20
        ? 'hot'
        : trajectoryMetrics.momDeltaPct >= 5
          ? 'warn'
          : trajectoryMetrics.momDeltaPct <= -5
            ? 'good'
            : 'plain';

  const compareWindowOptions = useMemo(
    () =>
      COMPARE_WINDOW_OPTIONS.map((opt) =>
        opt.id === 'mtd'
          ? {
              ...opt,
              label: home.isPastMonth ? formatMonthShort(home.billingMonth, true) : 'This month',
            }
          : opt,
      ),
    [home.isPastMonth, home.billingMonth],
  );

  return (
    <Card
      span={12}
      wide
      icon={BarChart3}
      tone="blue"
      title={mode === 'compare' ? compareLabel : 'Spend and adoption trajectory'}
      finding={cardFinding}
      info={
        mode === 'compare'
          ? `Compares up to ${MAX_COMPARE_SCOPES} ${unitNounPlural} side by side. Pace ratio compares budget utilization against elapsed time (1.00× is on budget pace). Select any row to drill into that ${unitNounSingular}.`
          : 'Bars show settled monthly spend (left axis) and the line tracks distinct active users per month (right axis). Annualized run-rate multiplies the selected month (or projected current month-end spend) by 12.'
      }
      action={
        <Segmented
          options={modeOptions}
          value={mode}
          onChange={setMode}
          label="Executive view mode"
          testId="exec-compare-mode-switch"
        />
      }
      testId="home-executive-compare-card"
    >
      {mode !== 'compare' ? (
        <div key={mode} className="anim-fade space-y-4 [--d:0ms]">
          {trajectoryLoad.error && !trajectoryLoad.data ? (
            <LoadError
              what="Executive trajectory"
              detail={trajectoryLoad.error}
              onRetry={trajectoryLoad.reload}
            />
          ) : !trajectoryLoad.data ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-[74px] w-full rounded-xl" />
                ))}
              </div>
              <Skeleton className="h-[276px] w-full rounded-xl" />
            </div>
          ) : trajectoryHealth.unavailable ? (
            <UsageUnavailableBanner
              title={trajectoryHealth.title}
              detail={trajectoryHealth.detail}
              onRetry={trajectoryLoad.reload}
              testId="exec-trajectory-unavailable"
            />
          ) : !hasTrajectoryData ? (
            <EmptyArt
              size="sm"
              title="No multi-month history yet"
              detail="Monthly spend bars, annualized run-rate, and active user trends appear here once requests are recorded."
            />
          ) : (
            <>
              <div
                data-testid="exec-trajectory-kpis"
                className="grid grid-cols-2 gap-3 lg:grid-cols-4"
              >
                <div className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5">
                  <p className="text-caption font-medium text-mid">Annualized run-rate</p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                    <CountUp value={trajectoryMetrics.annualizedRunRateUsd} format={formatMoney} />
                  </p>
                  <p className="mt-0.5 text-caption text-muted">{trajectoryMetrics.runRateBasis}</p>
                </div>

                <div className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5">
                  <p className="text-caption font-medium text-mid">Month-over-month spend</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2">
                    <p className="font-mono-tabular text-title font-semibold text-secondary-ink">
                      {trajectoryMetrics.momDeltaPct !== null
                        ? formatSignedPct(trajectoryMetrics.momDeltaPct)
                        : '—'}
                    </p>
                    {trajectoryMetrics.momDeltaPct !== null ? (
                      <Chip
                        tone={momTone}
                        icon={trajectoryMetrics.momDeltaPct >= 0 ? TrendingUp : TrendingDown}
                      >
                        {trajectoryMetrics.momDeltaPct >= 5
                          ? 'Rising'
                          : trajectoryMetrics.momDeltaPct <= -5
                            ? 'Easing'
                            : 'Steady'}
                      </Chip>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-caption text-muted">{trajectoryMetrics.momBasis}</p>
                </div>

                <div className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5">
                  <p className="text-caption font-medium text-mid">
                    {trajectoryWindow}-month spend
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                    <CountUp value={trajectoryMetrics.windowTotalUsd} format={formatMoney} />
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                    Avg. active month {formatMoney(trajectoryMetrics.avgMonthlyUsd)}
                  </p>
                </div>

                <div className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5">
                  <p className="text-caption font-medium text-mid">
                    {isPerson ? 'Active days (latest month)' : 'Active users (latest month)'}
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-title font-semibold text-secondary-ink">
                    <CountUp value={trajectoryMetrics.latestActiveCount} format={formatCount} />
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                    {trajectoryMetrics.spendPerActiveDevUsd !== null
                      ? `${formatMoney(trajectoryMetrics.spendPerActiveDevUsd)} / active user`
                      : `Peak ${formatCount(trajectoryMetrics.peakActiveCount)} in window`}
                  </p>
                </div>
              </div>

              <DualAxisChart
                label={`${trajectoryWindow}-month spend and ${isPerson ? 'active days' : 'active users'}`}
                height={276}
                x={trajectoryPoints.map((p) => p.shortLabel)}
                titles={trajectoryPoints.map((p) => p.fullLabel)}
                left={{
                  id: 'monthly-spend',
                  label: 'Monthly spend',
                  values: trajectoryPoints.map((p) => p.spendUsd),
                  color: 'var(--viz-1)',
                  format: formatMoney,
                  kind: 'columns',
                }}
                right={{
                  id: 'active-devs',
                  label: isPerson ? 'Active days' : 'Active users',
                  values: trajectoryPoints.map((p) =>
                    isPerson ? p.activeDays : p.activeDevelopers,
                  ),
                  color: 'var(--viz-2)',
                  format: formatCount,
                  min: 0,
                }}
                target={
                  showCapLine && monthlyCap !== null
                    ? {
                        value: monthlyCap,
                        label: `Monthly limit ${formatMoneyShort(monthlyCap)}`,
                        axis: 'left',
                        color: 'var(--warn-fill)',
                      }
                    : undefined
                }
                table={{
                  columns: [
                    { label: 'Month' },
                    { label: 'Spend', align: 'right' },
                    { label: isPerson ? 'Active days' : 'Active users', align: 'right' },
                    { label: 'Requests', align: 'right' },
                  ],
                  rows: trajectoryPoints.map((p) => [
                    p.fullLabel,
                    formatMoney(p.spendUsd),
                    formatCount(isPerson ? p.activeDays : p.activeDevelopers),
                    formatCount(p.requestCount),
                  ]),
                }}
              />
            </>
          )}

          {showSingleScopeNote ? (
            <div
              data-testid="exec-single-scope-note"
              className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-well/60 px-3.5 py-2.5 text-small text-mid"
            >
              <Info className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
              <span>
                {candidates.length === 0
                  ? `No ${unitNounPlural} configured yet — add at least two ${unitNounPlural} to enable side-by-side comparison.`
                  : `Only 1 ${unitNounSingular} (${candidates[0].name}) in this scope — add a second ${unitNounSingular} to compare ${unitNounPlural} side by side.`}
              </span>
            </div>
          ) : null}
        </div>
      ) : (
        <div key="compare" className="anim-fade space-y-4 [--d:0ms]" data-testid="exec-compare-panel">
          {/* Multi-select scope pills (up to 4) + compare window switch */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper/70 px-3.5 py-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-caption font-semibold text-mid">
                  Select up to {MAX_COMPARE_SCOPES} {unitNounPlural}
                </span>
                <span className="font-mono-tabular text-caption text-muted">
                  {activeCompareIds.length} / {Math.min(MAX_COMPARE_SCOPES, candidates.length)} selected
                </span>
                {candidates.length > 8 ? (
                  <label className="relative ml-auto min-w-[180px] flex-1 sm:max-w-[220px]">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={pickerQuery}
                      onChange={(e) => setPickerQuery(e.target.value)}
                      placeholder={`Filter ${unitNounPlural}…`}
                      aria-label={`Filter ${unitNounPlural}`}
                      className="preline-search-soft h-8 py-1 pr-2.5 pl-8 text-caption"
                    />
                  </label>
                ) : null}
              </div>

              <div
                role="group"
                aria-label={`Choose ${unitNounPlural} to compare`}
                className="flex flex-wrap gap-1.5"
              >
                {filteredCandidates.slice(0, 16).map((c) => {
                  const selected = activeCompareIds.includes(c.id);
                  const atMax = !selected && activeCompareIds.length >= MAX_COMPARE_SCOPES;
                  const swatch =
                    colorMap.get(c.id) ?? colorFor(compareScopeType === 'team' ? 'team' : 'unit', c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-pressed={selected}
                      disabled={atMax}
                      data-testid={`compare-scope-pill-${c.id}`}
                      onClick={() => toggleCandidate(c.id)}
                      className={cn(
                        'inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-small font-medium transition-[background-color,border-color,color,opacity] duration-150',
                        selected
                          ? 'border-accent-border bg-accent-subtle text-ink'
                          : atMax
                            ? 'cursor-not-allowed border-line bg-well/40 text-muted opacity-55'
                            : 'border-line bg-card text-mid hover:border-line-strong hover:bg-well hover:text-ink',
                      )}
                    >
                      <span
                        aria-hidden="true"
                        style={{ backgroundColor: selected ? swatch : 'var(--line-strong)' }}
                        className="size-2.5 shrink-0 rounded-[3px]"
                      />
                      <span className="max-w-[180px] truncate">{c.name}</span>
                      {selected ? (
                        <Check className="size-3.5 shrink-0 text-plot" strokeWidth={2.25} aria-hidden="true" />
                      ) : null}
                    </button>
                  );
                })}
                {filteredCandidates.length > 16 ? (
                  <span className="self-center px-1 text-caption text-muted">
                    +{filteredCandidates.length - 16} more — use filter
                  </span>
                ) : null}
              </div>
            </div>

            <div className="shrink-0 self-start">
              <Segmented
                options={compareWindowOptions}
                value={compareWindow}
                onChange={setCompareWindow}
                label="Comparison window"
                testId="exec-compare-window-switch"
              />
            </div>
          </div>

          {compareLoad.error && !compareLoad.data ? (
            <LoadError
              what={`Comparison across ${unitNounPlural}`}
              detail={compareLoad.error}
              onRetry={compareLoad.reload}
            />
          ) : !compareLoad.data && compareLoad.loading ? (
            <div className="space-y-3">
              <Skeleton className="h-[260px] w-full rounded-xl" />
              <Skeleton className="h-[180px] w-full rounded-xl" />
            </div>
          ) : compareLoad.data && compareChart ? (
            <div
              className={cn(
                'space-y-4 transition-opacity duration-150',
                compareLoad.loading && 'opacity-75',
              )}
            >
              <div className="space-y-2">
                {compareChart.series.some((s) => s.values.some((v) => (v ?? 0) > 0)) ? (
                  <TrendChart
                    label={`Spend comparison across ${unitNounPlural}`}
                    height={252}
                    x={compareChart.x}
                    series={compareChart.series}
                    todayIsPartial={!compareChart.isMonthly && !home.isPastMonth && compareWindow === 'mtd'}
                    table={compareChart.table}
                    header={
                      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-mid">
                        {compareChart.series.map((s) => (
                          <li key={s.id} className="inline-flex items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              style={{ backgroundColor: s.color }}
                              className="size-2.5 shrink-0 rounded-[3px]"
                            />
                            <span className="font-medium text-ink">{s.label}</span>
                          </li>
                        ))}
                      </ul>
                    }
                  />
                ) : (
                  <EmptyArt
                    size="sm"
                    title="No spend in this comparison window"
                    detail={`Selected ${unitNounPlural} recorded no settled spend during this period.`}
                  />
                )}
              </div>

              {/* Side-by-side Executive Scorecard Table */}
              <div className="overflow-hidden rounded-xl border border-line bg-card">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-paper/60 px-3.5 py-2.5">
                  <h3 className="text-small font-semibold text-secondary-ink">
                    Executive scorecard
                  </h3>
                  <p className="text-caption text-muted">
                    {compareWindow === 'mtd'
                      ? 'Budget used and pace ratio measured against the current billing month limit'
                      : compareWindow === '30d'
                        ? 'Budget used and pace ratio measured against 1× monthly limit'
                        : `Budget used and pace ratio show average monthly spend across ${compareWindow} vs. monthly limit`}
                  </p>
                </div>

                <Table
                  bare
                  label={`Executive scorecard comparing ${unitNounPlural}`}
                  minWidth={760}
                  testId="exec-compare-scorecard-table"
                >
                  <thead>
                    <tr>
                      <Th>{compareScopeType === 'team' ? 'Team' : 'Business unit'}</Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'spend' ? sortDir : null}
                        onSort={() => toggleSort('spend')}
                      >
                        Spend
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'budget' ? sortDir : null}
                        onSort={() => toggleSort('budget')}
                      >
                        Budget used
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'pace' ? sortDir : null}
                        onSort={() => toggleSort('pace')}
                      >
                        Pace ratio
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'cache' ? sortDir : null}
                        onSort={() => toggleSort('cache')}
                      >
                        Cache hit rate
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'adoption' ? sortDir : null}
                        onSort={() => toggleSort('adoption')}
                      >
                        Adoption rate
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'perDev' ? sortDir : null}
                        onSort={() => toggleSort('perDev')}
                      >
                        Spend / active user
                      </Th>
                      <Th
                        align="right"
                        sorted={sortKey === 'error' ? sortDir : null}
                        onSort={() => toggleSort('error')}
                      >
                        Error rate
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {enrichedScorecards.map(({ card, pace }) => {
                      const swatch =
                        colorMap.get(card.scopeId) ??
                        colorFor(compareScopeType === 'team' ? 'team' : 'unit', card.scopeId);
                      const drillTarget = {
                        page: 'home' as const,
                        params: {
                          scopeType: card.scopeType,
                          scopeId: card.scopeId,
                        },
                      };
                      const cacheGood =
                        card.requestCount > 0 && card.cacheHitRatePct >= home.cache.targetPct;
                      const errorClass =
                        card.errorRatePct >= 5
                          ? 'font-semibold text-bad'
                          : card.errorRatePct >= 1
                            ? 'font-semibold text-warn'
                            : 'text-mid';
                      return (
                        <tr key={card.scopeId} data-testid={`scorecard-row-${card.scopeId}`}>
                          <td>
                            <Link
                              to={drillTarget}
                              className="group inline-flex max-w-full items-center gap-2 text-small font-semibold text-ink transition-colors hover:text-plot"
                            >
                              <span
                                aria-hidden="true"
                                style={{ backgroundColor: swatch }}
                                className="size-2.5 shrink-0 rounded-[3px]"
                              />
                              <span className="truncate group-hover:underline">{card.scopeName}</span>
                              <ArrowUpRight
                                className="size-3.5 shrink-0 text-muted transition-colors group-hover:text-plot"
                                strokeWidth={1.75}
                                aria-hidden="true"
                              />
                            </Link>
                            {card.costCenter ? (
                              <span className="mt-0.5 block pl-[18px] text-caption text-muted">
                                {card.costCenter}
                              </span>
                            ) : null}
                          </td>
                          <td className="text-right font-mono-tabular font-semibold text-ink">
                            {formatMoney(card.totalUsd)}
                          </td>
                          <td className="text-right font-mono-tabular">
                            {pace.budgetPct !== null ? (
                              <Chip
                                tone={pace.budgetTone}
                                title={
                                  card.effectiveLimitUsd !== null
                                    ? `Monthly limit: ${formatMoney(card.effectiveLimitUsd)}`
                                    : undefined
                                }
                              >
                                {formatPctCompact(pace.budgetPct)}
                              </Chip>
                            ) : (
                              <span className="text-caption text-muted">Uncapped</span>
                            )}
                          </td>
                          <td className="text-right font-mono-tabular">
                            {pace.paceRatio !== null ? (
                              <Chip tone={pace.paceTone}>{pace.paceRatio.toFixed(2)}×</Chip>
                            ) : (
                              <span className="text-caption text-muted">—</span>
                            )}
                          </td>
                          <td
                            className={cn(
                              'text-right font-mono-tabular',
                              cacheGood ? 'font-semibold text-good' : 'text-ink',
                            )}
                          >
                            {card.requestCount > 0 ? `${card.cacheHitRatePct.toFixed(1)}%` : '—'}
                          </td>
                          <td
                            className="text-right font-mono-tabular text-ink"
                            title={`${formatCount(card.activeUsersCount)} of ${formatCount(card.provisionedUsersCount)} active users`}
                          >
                            {card.provisionedUsersCount > 0 ? (
                              <>
                                <span>{formatPctCompact(card.adoptionRatePct)}</span>
                                <span className="ml-1.5 text-caption text-muted">
                                  ({formatCount(card.activeUsersCount)}/{formatCount(card.provisionedUsersCount)})
                                </span>
                              </>
                            ) : (
                              <span className="text-caption text-muted">—</span>
                            )}
                          </td>
                          <td className="text-right font-mono-tabular text-ink">
                            {card.activeUsersCount > 0
                              ? formatMoney(card.avgCostPerActiveUserUsd)
                              : '—'}
                          </td>
                          <td className={cn('text-right font-mono-tabular', errorClass)}>
                            {card.requestCount > 0 ? `${card.errorRatePct.toFixed(2)}%` : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}
