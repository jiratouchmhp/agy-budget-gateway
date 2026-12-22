import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  ChargebackReportResponse,
  DailyUsagePoint,
  DisplayCurrency,
  FinOpsDigestPayload,
  FinOpsEfficiencyResponse,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  OpsCapabilities,
  PreviousPeriodDailyPoint,
  ScopeType,
  ScopeUsageRow,
  TelemetrySourceId,
  TokenUsageAnalyticsResponse,
  ToolCategory,
  ToolTelemetrySource,
  UsageTimeRange,
  UserRole,
} from '@agy/shared';
import { DEFAULT_BUDGET_THRESHOLDS } from '@agy/shared';
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  GitBranch,
  Layers,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import {
  acknowledgeBudgetAlert,
  buildExecutiveReportUrl,
  buildToolAnalyticsExportCsvUrl,
  buildTopSpendersCsvUrl,
  buildUsageExportCsvUrl,
  decideTopUp,
  getFinOpsChargeback,
  getFinOpsDigestPreview,
  getFinOpsEfficiency,
  getHierarchy,
  getModels,
  getToolUsageAnalytics,
  getTopSpenders,
  getUsageAnalytics,
  type ExtendedTokenUsageAnalyticsResponse,
  type ExtendedToolUsageAnalyticsResponse,
  type TopSpendersLeaderboardResponse,
} from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
import {
  AdoptionFunnelTile,
  HourlyDemandTile,
  SpendDistributionTile,
} from '../components/charts/ExecutiveCharts';
import {
  ActivityHeatmapPanel,
  ExpandableModelAttributionList,
  LiveVelocityCard,
  TelemetryHealthPopover,
} from '../components/charts/TokenMonitorWidgets';
import { ChargebackFocusTab } from '../components/finops/ChargebackFocusTab';
import { FinOpsEfficiencyTab } from '../components/finops/FinOpsEfficiencyTab';
import { ToolsUsageTab } from '../components/finops/ToolsUsageTab';
import { WhatIfSimulatorTab } from '../components/finops/WhatIfSimulatorTab';
import { ModelVendorIcon } from '../components/icons/BrandIcons';
import { DownloadIcon, RefreshCwIcon } from '../components/icons/ShadcnIcons';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import {
  AttachedKpiTabStrip,
  BarOverlayLeaderboard,
  PrelineEmptyState,
  SegmentedMicroMeter,
  SemiCircleArcGauge,
  type AttachedKpiTabItem,
  type BarOverlayLeaderboardRow,
} from '../components/preline/PrelinePrimitives';
import { BudgetDecisionTag, ReconciliationStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  TokenBreakdownChart,
  TokenMixSegmentBar,
  type ChartMetricMode,
} from '../components/TokenBreakdownChart';
import { cn } from '../utils/cn';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatPercent,
  formatScopeLabel,
  formatShortDate,
  formatTokens,
  formatUsdSubtitle,
  pluralize,
} from '../utils/format';

type ProviderFilter = 'all' | 'google' | 'anthropic' | 'openai' | 'xai';
type ChildSort = 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
type TopSpendersSort = 'spend_desc' | 'utilization_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
type BreakdownTab = 'scope' | 'model' | 'daily';
type GovernanceCardTab = 'approvals' | 'alerts';
type AdoptionCardTab = 'funnel' | 'distribution';
type DashboardViewTab = 'overview' | 'efficiency' | 'tools' | 'simulator' | 'chargeback';
type HeroKpiTabId = 'spend' | 'savings' | 'adoption' | 'guardrails';
type HeroChartMetric = 'spend' | 'burnup' | 'anatomy' | 'savings' | 'tokens' | 'requests';

const DEEP_TELEMETRY_STORAGE_KEY = 'agy.dashboard.deepOpen';

/** Shown instead of a rate or average when there was nothing to measure. */
const NO_DATA = 'No data yet';
const NO_DATA_HINT = 'Shows once people send requests.';

const FIRST_ALERT_LEVEL = `${DEFAULT_BUDGET_THRESHOLDS.alertPct1}%`;

/** Teams and people past their first alert level, each measured against their own cap. */
interface NearCapCounts {
  teams: number;
  people: number;
}

/** What the same period would have cost with one paid seat for each active person. */
interface SeatComparison {
  seatPriceUsd: number;
  seatCostUsd: number;
  /** Positive when seats would have cost more than the actual spend. */
  differenceUsd: number;
  activePeople: number;
}

function countPeople(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'person' : 'people'}`;
}

function countTeams(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'team' : 'teams'}`;
}

/** Whole percent, with one decimal when rounding would claim a full 100% or an empty 0%. */
function formatShare(pct: number): string {
  const rounded = Math.round(pct);
  const misleading = (rounded === 100 && pct < 100) || (rounded === 0 && pct > 0);
  return formatPercent(pct, misleading ? 1 : 0);
}

/** "2 teams and 4 people are past 70%" */
function describeNearCap({ teams, people }: NearCapCounts): string {
  const groups: string[] = [];
  if (teams > 0) groups.push(countTeams(teams));
  if (people > 0) groups.push(countPeople(people));
  if (groups.length === 0) return `No team or person is past ${FIRST_ALERT_LEVEL}`;
  return `${groups.join(' and ')} ${teams + people === 1 ? 'is' : 'are'} past ${FIRST_ALERT_LEVEL}`;
}

export interface DashboardScopeSelection {
  scopeType: ScopeType;
  scopeId: string;
}

const RANGE_OPTIONS: Array<{ id: UsageTimeRange; label: string }> = [
  { id: '7d', label: '7D' },
  { id: '14d', label: '14D' },
  { id: '30d', label: '30D' },
  { id: '90d', label: '90D' },
  { id: 'mtd', label: 'MTD' },
  { id: 'qtd', label: 'QTD' },
  { id: 'ytd', label: 'YTD' },
  { id: 'last_month', label: 'Last mo' },
];

function buildRecentMonthOptions(count = 12): Array<{ value: string; label: string }> {
  const now = new Date();
  const out: Array<{ value: string; label: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const label = dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    out.push({ value: `${y}-${m}`, label });
  }
  return out;
}

function getInitials(name: string | null | undefined): string {
  const cleaned = (name ?? '').trim();
  if (!cleaned) return '??';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase();
}

function buildAreaLinePath(
  values: number[],
  width: number,
  height: number,
  maxVal: number,
  padTop = 14,
  padBottom = 10,
): string {
  if (values.length === 0) return '';
  const usableH = height - padTop - padBottom;
  const safeMax = Math.max(maxVal, 1e-6);
  const toY = (v: number) => padTop + usableH - (Math.max(0, v) / safeMax) * usableH;

  if (values.length === 1) {
    const y = toY(values[0]);
    return `M0 ${y.toFixed(2)} H${width}`;
  }
  const step = width / (values.length - 1);
  return values.reduce((d, v, i) => {
    const x = i * step;
    const y = toY(v);
    if (i === 0) return `M${x.toFixed(2)} ${y.toFixed(2)}`;
    const prevX = (i - 1) * step;
    const prevY = toY(values[i - 1]);
    const midX = (prevX + x) / 2;
    return `${d} C${midX.toFixed(2)} ${prevY.toFixed(2)} ${midX.toFixed(2)} ${y.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`;
  }, '');
}

/* ---------------------------------------------------------------------------
 * Preline Compact Table Pagination Footer (< 1 of N >)
 * -------------------------------------------------------------------------*/

interface PrelineTablePaginationProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  itemLabel: string;
  pageSizeOptions?: number[];
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
}

function PrelineTablePagination({
  page,
  pageSize,
  total,
  totalPages,
  itemLabel,
  pageSizeOptions = [10, 25, 50, 100],
  onPageChange,
  onPageSizeChange,
}: PrelineTablePaginationProps) {
  const safeTotalPages = Math.max(1, totalPages);
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-card px-5 py-3 text-xs text-mid">
      <span className="tabular-nums-strict">
        Showing <strong className="font-semibold text-ink">{from.toLocaleString('en-US')}</strong>–
        <strong className="font-semibold text-ink">{to.toLocaleString('en-US')}</strong> of{' '}
        <strong className="font-semibold text-ink">{total.toLocaleString('en-US')}</strong>{' '}
        {itemLabel}
      </span>

      <div className="flex items-center gap-3">
        {onPageSizeChange ? (
          <label className="flex items-center gap-1.5 text-xs text-muted">
            <span>Rows</span>
            <select
              aria-label={`Rows per page for ${itemLabel}`}
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className="h-7 rounded-lg border border-line bg-card px-2 font-mono-tabular text-xs text-ink focus:border-plot focus:outline-none"
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
            aria-label={`Previous ${itemLabel} page`}
            className="grid size-7 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
          <span className="inline-flex h-7 items-center rounded-lg border border-line bg-paper px-2.5 font-mono-tabular text-xs font-medium text-ink">
            {page}
          </span>
          <span className="px-1 text-xs text-muted tabular-nums-strict">
            of {safeTotalPages}
          </span>
          <button
            type="button"
            disabled={page >= safeTotalPages}
            onClick={() => onPageChange(Math.min(safeTotalPages, page + 1))}
            aria-label={`Next ${itemLabel} page`}
            className="grid size-7 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Preline Analytics Dual-Series Telemetry Chart (rendered inside Hero Card)
 * -------------------------------------------------------------------------*/

interface PrelineHeroTelemetryChartProps {
  metric: HeroChartMetric;
  onSelectMetric: (next: HeroChartMetric) => void;
  dailySeries: DailyUsagePoint[];
  previousDailySeries?: PreviousPeriodDailyPoint[];
  previousSpendUsd?: number;
  previousRequests?: number;
  effectiveBudgetUsd?: number | null;
  downgradePct?: number;
  hardStopPct?: number;
  subtitle: string;
  isScopeUncapped: boolean;
  isRollingWindow: boolean;
  kpiPrimarySpendUsd: number;
  guardrails?: TokenUsageAnalyticsResponse['guardrails'];
  nearCap: NearCapCounts;
  seatComparison: SeatComparison | null;
  /** Shows an admin where to enter or change the seat price. */
  canSetSeatPrice: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  /** `teams` and `people` open the scopes past their first alert level, highest use first. */
  onNavigateGuardrail: (target: BudgetStatus | 'approvals' | 'teams' | 'people') => void;
  onOpenSeatPriceSettings: () => void;
}

function PrelineHeroTelemetryChart({
  metric,
  onSelectMetric,
  dailySeries,
  previousDailySeries = [],
  previousSpendUsd = 0,
  previousRequests = 0,
  effectiveBudgetUsd = null,
  downgradePct = 90,
  hardStopPct = 100,
  subtitle,
  isScopeUncapped,
  isRollingWindow,
  kpiPrimarySpendUsd,
  guardrails,
  nearCap,
  seatComparison,
  canSetSeatPrice,
  displayCurrency,
  exchangeRateToUsd,
  onNavigateGuardrail,
  onOpenSeatPriceSettings,
}: PrelineHeroTelemetryChartProps) {
  const gradientId = useId();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [anatomyMode, setAnatomyMode] = useState<ChartMetricMode>('cost');
  const fmtMoney = useCallback(
    (usd: number, decimals?: number) =>
      formatDisplayCurrency(usd, {
        currency: displayCurrency,
        rate: exchangeRateToUsd,
        decimals,
      }),
    [displayCurrency, exchangeRateToUsd],
  );

  const chartW = 1200;
  const chartH = 192;
  const padTop = 14;
  const padBottom = 10;

  const hasBudgetRunway = effectiveBudgetUsd !== null && effectiveBudgetUsd > 0;
  // Quiet days come back as zeros, so a period without any requests still has a point for each day.
  const hasActivity =
    dailySeries.length > 0 &&
    [...dailySeries, ...previousDailySeries].some((d) => d.requestCount > 0 || d.totalUsd > 0);
  const hasAnatomyBreakdown = dailySeries.some(
    (d) =>
      d.inputCostUsd > 0 ||
      d.outputCostUsd > 0 ||
      d.thinkingCostUsd > 0 ||
      d.cachedInputCostUsd > 0,
  );

  const {
    currentValues,
    previousValues,
    budgetRunwayValues,
    headline,
    previousLabel,
    periodVariancePct,
    isVariancePositive,
  } = useMemo(() => {
    const cumulative: number[] = [];
    let acc = 0;
    for (const d of dailySeries) {
      acc += d.totalUsd;
      cumulative.push(acc);
    }
    const runway =
      hasBudgetRunway && dailySeries.length > 0
        ? dailySeries.map((_, idx) =>
            ((idx + 1) / Math.max(1, dailySeries.length)) * (effectiveBudgetUsd ?? 0),
          )
        : [];

    const curVals =
      metric === 'burnup'
        ? cumulative
        : dailySeries.map((d) =>
            metric === 'spend' || metric === 'anatomy'
              ? d.totalUsd
              : metric === 'savings'
                ? d.cacheSavingsUsd + d.downgradeSavingsUsd
                : metric === 'tokens'
                  ? d.totalTokens
                  : d.requestCount,
          );

    const prevVals = dailySeries.map((_, idx) => {
      const p = previousDailySeries[idx];
      if (!p) return 0;
      if (metric === 'spend') return p.totalUsd;
      if (metric === 'requests') return p.requestCount;
      return 0;
    });

    const sumCur =
      metric === 'burnup'
        ? (cumulative[cumulative.length - 1] ?? 0)
        : curVals.reduce((a, b) => a + b, 0);
    // The API returns the earlier period's cache savings but not its downgrade savings, so there is
    // no like-for-like total to compare "savings" with.
    const sumPrev =
      metric === 'spend' || metric === 'anatomy'
        ? previousSpendUsd
        : metric === 'requests'
          ? previousRequests
          : 0;

    const fmtVal = (v: number) =>
      metric === 'requests'
        ? Math.round(v).toLocaleString('en-US')
        : metric === 'tokens'
          ? formatTokens(v)
          : fmtMoney(v);

    const pctDiff = sumPrev > 0 ? ((sumCur - sumPrev) / sumPrev) * 100 : null;
    const invertGood = metric === 'spend' || metric === 'anatomy';
    const good = pctDiff === null ? null : invertGood ? pctDiff <= 0 : pctDiff >= 0;

    return {
      currentValues: curVals,
      previousValues: prevVals,
      budgetRunwayValues: runway,
      headline: fmtVal(sumCur),
      previousLabel:
        metric === 'burnup' && hasBudgetRunway
          ? `${fmtMoney(effectiveBudgetUsd ?? 0, 0)} scope cap`
          : metric === 'tokens'
            ? `${dailySeries.length}-day token volume`
            : metric === 'savings'
              ? 'From cache use and downgrades'
              : `${fmtVal(sumPrev)} prior period`,
      periodVariancePct: pctDiff,
      isVariancePositive: good,
    };
  }, [
    dailySeries,
    previousDailySeries,
    metric,
    previousSpendUsd,
    previousRequests,
    effectiveBudgetUsd,
    hasBudgetRunway,
    fmtMoney,
  ]);

  const budgetCeilingRef =
    metric === 'burnup' && hasBudgetRunway ? (effectiveBudgetUsd ?? 0) : 0;
  const maxVal = Math.max(0.01, ...currentValues, ...previousValues, budgetCeilingRef) * 1.14;
  const currentPath = buildAreaLinePath(currentValues, chartW, chartH, maxVal, padTop, padBottom);
  const previousPath =
    (metric === 'spend' || metric === 'requests') && previousValues.some((v) => v > 0)
      ? buildAreaLinePath(previousValues, chartW, chartH, maxVal, padTop, padBottom)
      : metric === 'burnup' && budgetRunwayValues.length > 0
        ? buildAreaLinePath(budgetRunwayValues, chartW, chartH, maxVal, padTop, padBottom)
        : '';

  const usableH = chartH - padTop - padBottom;
  const yOf = (v: number) => padTop + usableH - (Math.max(0, v) / maxVal) * usableH;

  const lastVal = currentValues[currentValues.length - 1] ?? 0;
  const lastY = yOf(lastVal);

  const activePoint = hoverIdx !== null ? dailySeries[hoverIdx] : null;
  const activePrev = hoverIdx !== null ? previousDailySeries[hoverIdx] : null;
  const activeX =
    hoverIdx !== null && dailySeries.length > 1
      ? (hoverIdx / (dailySeries.length - 1)) * chartW
      : chartW;
  const activeY = hoverIdx !== null ? yOf(currentValues[hoverIdx] ?? 0) : lastY;
  const activePrevVal = hoverIdx !== null ? (previousValues[hoverIdx] ?? 0) : 0;
  const activePrevY = hoverIdx !== null && previousPath ? yOf(activePrevVal) : null;

  const hoverVariancePct = useMemo(() => {
    if (hoverIdx === null || !activePoint) return null;
    if (metric === 'spend' && activePrev && activePrev.totalUsd > 0) {
      return ((activePoint.totalUsd - activePrev.totalUsd) / activePrev.totalUsd) * 100;
    }
    if (metric === 'requests' && activePrev && activePrev.requestCount > 0) {
      return ((activePoint.requestCount - activePrev.requestCount) / activePrev.requestCount) * 100;
    }
    if (metric === 'burnup' && budgetRunwayValues[hoverIdx] > 0) {
      const cum = currentValues[hoverIdx] ?? 0;
      return ((cum - budgetRunwayValues[hoverIdx]) / budgetRunwayValues[hoverIdx]) * 100;
    }
    return null;
  }, [hoverIdx, activePoint, activePrev, metric, budgetRunwayValues, currentValues]);

  const axisTicks = useMemo(() => {
    if (dailySeries.length <= 7) return dailySeries.map((d) => formatShortDate(d.date));
    const count = 7;
    const out: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const idx = Math.round((i * (dailySeries.length - 1)) / (count - 1));
      out.push(formatShortDate(dailySeries[idx].date));
    }
    return out;
  }, [dailySeries]);

  const formatYAxis = (v: number) => {
    if (metric === 'requests') return Math.round(v).toLocaleString('en-US');
    if (metric === 'tokens') return formatTokens(v);
    const rate =
      displayCurrency && displayCurrency !== 'USD' && exchangeRateToUsd && exchangeRateToUsd > 0
        ? exchangeRateToUsd
        : 1;
    const converted = Math.abs(v * rate);
    return formatDisplayCurrency(v, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      compact: true,
      decimals:
        converted === 0 ||
        converted >= 100 ||
        displayCurrency === 'JPY' ||
        displayCurrency === 'IDR'
          ? 0
          : converted >= 1
            ? 1
            : 2,
    });
  };

  const tabOptions: Array<readonly [HeroChartMetric, string]> = [
    ['spend', 'Spend'],
    ['burnup', 'Burn-Up'],
    ...(hasAnatomyBreakdown ? ([['anatomy', 'Anatomy']] as const) : []),
    ['savings', 'Savings'],
    ['tokens', 'Tokens'],
    ['requests', 'Requests'],
  ];

  const titles: Record<HeroChartMetric, string> = {
    spend: 'Inference spend trend',
    burnup: 'Cumulative burn-up vs. budget',
    anatomy: 'Daily token cost anatomy',
    savings: 'Savings realised',
    tokens: 'Token consumption volume',
    requests: 'Gateway request volume',
  };

  const capLineY =
    metric === 'burnup' && hasBudgetRunway
      ? yOf(((effectiveBudgetUsd ?? 0) * hardStopPct) / 100)
      : null;
  const dgLineY =
    metric === 'burnup' && hasBudgetRunway
      ? yOf(((effectiveBudgetUsd ?? 0) * downgradePct) / 100)
      : null;

  return (
    <div className="p-5 sm:p-6">
      {/* Chart Header + Subtle View Selector Pills */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-semibold text-ink">{titles[metric]}</h2>

            <div
              role="tablist"
              aria-label="Hero telemetry chart view"
              className="inline-flex max-w-full items-center overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well p-0.5 text-xs"
            >
              {tabOptions.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={metric === id}
                  onClick={() => onSelectMetric(id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                    metric === id
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {metric === 'anatomy' ? (
              <div
                role="group"
                aria-label="Anatomy metric unit"
                className="inline-flex items-center rounded-lg border border-line bg-well p-0.5 text-[11px]"
              >
                <button
                  type="button"
                  onClick={() => setAnatomyMode('cost')}
                  className={cn(
                    'rounded-md px-2 py-0.5 font-medium transition-colors',
                    anatomyMode === 'cost' ? 'bg-card text-ink shadow-2xs' : 'text-mid hover:text-ink',
                  )}
                >
                  Cost
                </button>
                <button
                  type="button"
                  onClick={() => setAnatomyMode('tokens')}
                  className={cn(
                    'rounded-md px-2 py-0.5 font-medium transition-colors',
                    anatomyMode === 'tokens' ? 'bg-card text-ink shadow-2xs' : 'text-mid hover:text-ink',
                  )}
                >
                  Tokens
                </button>
              </div>
            ) : null}

            {isScopeUncapped ? (
              <span
                data-testid="kpi-uncapped-badge"
                className="rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-mid"
              >
                Uncapped
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
            <span className="truncate">{subtitle}</span>

            {metric === 'anatomy' ? (
              <span className="inline-flex flex-wrap items-center gap-3 text-[11.5px] text-mid">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-plot" aria-hidden="true" />
                  Uncached In
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-chart-cyan" aria-hidden="true" />
                  Output
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-blue-3" aria-hidden="true" />
                  Thinking
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-previous" aria-hidden="true" />
                  Cached In
                </span>
              </span>
            ) : metric === 'burnup' ? (
              <span className="inline-flex items-center gap-3 text-[11.5px] text-mid">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-plot" aria-hidden="true" />
                  Cumulative spend
                </span>
                {hasBudgetRunway ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-previous" aria-hidden="true" />
                    Linear runway
                  </span>
                ) : null}
              </span>
            ) : (
              <span className="inline-flex items-center gap-3 text-[11.5px] text-mid">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-plot" aria-hidden="true" />
                  This period
                </span>
                {metric === 'spend' || metric === 'requests' ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-previous" aria-hidden="true" />
                    Previous period
                  </span>
                ) : null}
              </span>
            )}
          </div>
        </div>

        {/* Right Metric Summary + Variance Pill */}
        <div className="flex shrink-0 flex-col items-end text-right">
          <div className="flex items-center gap-2">
            <span
              data-testid={isRollingWindow ? undefined : 'dashboard-total-usd'}
              title={formatUsdSubtitle(kpiPrimarySpendUsd) ?? undefined}
              className="text-[22px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
            >
              {headline}
            </span>

            {periodVariancePct !== null ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium tabular-nums-strict',
                  isVariancePositive
                    ? 'bg-positive-soft text-teal'
                    : 'bg-status-blocked-bg text-status-blocked',
                )}
              >
                {periodVariancePct >= 0 ? (
                  <TrendingUp className="size-3" aria-hidden="true" />
                ) : (
                  <TrendingDown className="size-3" aria-hidden="true" />
                )}
                {periodVariancePct >= 0 ? '+' : ''}
                {periodVariancePct.toFixed(1)}%
              </span>
            ) : metric === 'burnup' && hasBudgetRunway ? (
              <span className="rounded-full bg-blue-1 px-2 py-0.5 font-mono-tabular text-[11.5px] font-semibold text-plot">
                {Math.round(((currentValues[currentValues.length - 1] ?? 0) / Math.max(effectiveBudgetUsd ?? 1, 0.01)) * 100)}% of cap
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted tabular-nums-strict">{previousLabel}</p>
        </div>
      </div>

      {/* Contextual Action Strip for Guardrails & Benchmark Settings */}
      {metric === 'requests' && guardrails ? (
        <div
          data-testid="kpi-guardrails"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onNavigateGuardrail('blocked')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium transition-colors tabular-nums-strict',
                guardrails.blockedCount > 0
                  ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
                  : 'border-line bg-card text-mid hover:bg-well hover:text-ink',
              )}
            >
              <strong>{guardrails.blockedCount}</strong> Blocked
            </button>
            <button
              type="button"
              onClick={() => onNavigateGuardrail('downgraded')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium transition-colors tabular-nums-strict',
                guardrails.downgradedCount > 0
                  ? 'border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded'
                  : 'border-line bg-card text-mid hover:bg-well hover:text-ink',
              )}
            >
              <strong>{guardrails.downgradedCount}</strong> Downgraded
            </button>
            <span
              data-testid="near-cap-summary"
              title={`Each team and person is measured against their own first alert level, ${FIRST_ALERT_LEVEL} unless it was changed.`}
              className={cn(
                'rounded-full border px-2.5 py-0.5 font-medium tabular-nums-strict',
                nearCap.teams + nearCap.people > 0
                  ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                  : 'border-line bg-card text-mid',
              )}
            >
              {nearCap.teams + nearCap.people === 0 ? (
                describeNearCap(nearCap)
              ) : (
                <>
                  {nearCap.teams > 0 ? (
                    <button
                      type="button"
                      onClick={() => onNavigateGuardrail('teams')}
                      className="font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      {countTeams(nearCap.teams)}
                    </button>
                  ) : null}
                  {nearCap.teams > 0 && nearCap.people > 0 ? ' and ' : null}
                  {nearCap.people > 0 ? (
                    <button
                      type="button"
                      onClick={() => onNavigateGuardrail('people')}
                      className="font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      {countPeople(nearCap.people)}
                    </button>
                  ) : null}
                  {` ${nearCap.teams + nearCap.people === 1 ? 'is' : 'are'} past ${FIRST_ALERT_LEVEL}`}
                </>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigateGuardrail('approvals')}
            className="font-medium text-plot hover:underline"
          >
            Review {pluralize(guardrails.pendingTopupsCount, 'pending top-up')} →
          </button>
        </div>
      ) : metric === 'savings' && (seatComparison || canSetSeatPrice) ? (
        <div
          data-testid="seat-comparison"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-xs text-mid"
        >
          <span className="tabular-nums-strict">
            {seatComparison ? (
              <>
                Seats at {fmtMoney(seatComparison.seatPriceUsd)} a month for the{' '}
                {countPeople(seatComparison.activePeople)} active in this period would have cost{' '}
                {fmtMoney(seatComparison.seatCostUsd, 0)}. That is{' '}
                <strong className="text-ink">
                  {fmtMoney(Math.abs(seatComparison.differenceUsd), 0)}{' '}
                  {seatComparison.differenceUsd >= 0 ? 'more' : 'less'}
                </strong>{' '}
                than you spent.
              </>
            ) : (
              'To compare this spend with paying per seat, add your seat price in the settings.'
            )}
          </span>
          {canSetSeatPrice ? (
            <button
              type="button"
              onClick={onOpenSeatPriceSettings}
              className="shrink-0 font-medium text-plot hover:underline"
            >
              {seatComparison ? 'Change the price →' : 'Open settings →'}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Chart Canvas */}
      <div className="mt-4" data-testid="spend-area-chart">
        {metric === 'anatomy' ? (
          <TokenBreakdownChart data={dailySeries} metricMode={anatomyMode} height={216} />
        ) : !hasActivity ? (
          <PrelineEmptyState title={NO_DATA} description={NO_DATA_HINT} />
        ) : (
          <div className="flex items-stretch gap-3">
            {/* Compact Y-Axis Labels */}
            <div
              aria-hidden="true"
              className="hidden w-12 shrink-0 flex-col justify-between py-2 text-right font-mono-tabular text-[11px] text-muted sm:flex"
            >
              <span>{formatYAxis(maxVal)}</span>
              <span>{formatYAxis(maxVal / 2)}</span>
              <span>{formatYAxis(0)}</span>
            </div>

            <div className="min-w-0 flex-1">
              <div
                className="relative"
                onMouseLeave={() => setHoverIdx(null)}
                onMouseMove={(e) => {
                  if (dailySeries.length === 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(
                    0,
                    Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)),
                  );
                  const idx = Math.round(ratio * (dailySeries.length - 1));
                  setHoverIdx(idx);
                }}
              >
                <svg
                  viewBox={`0 0 ${chartW} ${chartH}`}
                  preserveAspectRatio="none"
                  className="block h-[192px] w-full overflow-visible"
                  role="img"
                  aria-label={`${titles[metric]} chart`}
                >
                  <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--plot)" stopOpacity="0.18" />
                      <stop offset="100%" stopColor="var(--plot)" stopOpacity="0" />
                    </linearGradient>
                  </defs>

                  {[0.25, 0.5, 0.75, 1].map((f) => (
                    <line
                      key={f}
                      x1="0"
                      x2={chartW}
                      y1={padTop + usableH * f}
                      y2={padTop + usableH * f}
                      stroke="var(--line)"
                      strokeDasharray={f === 1 ? undefined : '3 3'}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}

                  {dgLineY !== null ? (
                    <line
                      x1="0"
                      x2={chartW}
                      y1={dgLineY}
                      y2={dgLineY}
                      stroke="var(--status-downgraded)"
                      strokeOpacity="0.55"
                      strokeWidth="1.25"
                      strokeDasharray="4 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}

                  {capLineY !== null ? (
                    <line
                      x1="0"
                      x2={chartW}
                      y1={capLineY}
                      y2={capLineY}
                      stroke="var(--status-blocked)"
                      strokeOpacity="0.6"
                      strokeWidth="1.25"
                      strokeDasharray="4 3"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}

                  {previousPath ? (
                    <path
                      d={previousPath}
                      fill="none"
                      stroke="var(--previous)"
                      strokeWidth="1.75"
                      strokeDasharray="4 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}

                  {currentPath ? (
                    <>
                      <path
                        d={`${currentPath} V${chartH - padBottom} H0 Z`}
                        fill={`url(#${gradientId})`}
                      />
                      <path
                        d={currentPath}
                        fill="none"
                        stroke="var(--plot)"
                        strokeWidth="2.25"
                        vectorEffect="non-scaling-stroke"
                      />
                    </>
                  ) : null}

                  {hoverIdx !== null ? (
                    <line
                      x1={activeX}
                      x2={activeX}
                      y1={padTop}
                      y2={chartH - padBottom}
                      stroke="var(--line-strong)"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}
                </svg>

                {/* Primary Curve Active Point Marker */}
                <span
                  style={{
                    left: `${(activeX / chartW) * 100}%`,
                    top: `${(activeY / chartH) * 192}px`,
                  }}
                  className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-2.5 rounded-full bg-plot ring-2 ring-card"
                />

                {/* Previous Curve Active Point Marker */}
                {activePrevY !== null ? (
                  <span
                    style={{
                      left: `${(activeX / chartW) * 100}%`,
                      top: `${(activePrevY / chartH) * 192}px`,
                    }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 size-2 rounded-full bg-previous ring-2 ring-card"
                  />
                ) : null}

                {/* Preline Variance-Comparing Tooltip */}
                {activePoint && hoverIdx !== null ? (
                  <div
                    style={{
                      left: `${Math.min(82, Math.max(18, (activeX / chartW) * 100))}%`,
                    }}
                    className="pointer-events-none absolute top-1 z-20 min-w-[210px] -translate-x-1/2 rounded-xl border border-line bg-card px-3.5 py-2.5 text-xs shadow-[var(--shadow-popover)]"
                  >
                    <div className="flex items-center justify-between gap-3 border-b border-line pb-1.5">
                      <span className="font-semibold text-ink">
                        {formatShortDate(activePoint.date)}
                      </span>
                      {hoverVariancePct !== null ? (
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold',
                            (metric === 'spend' || metric === 'burnup'
                              ? hoverVariancePct <= 0
                              : hoverVariancePct >= 0)
                              ? 'bg-positive-soft text-teal'
                              : 'bg-status-blocked-bg text-status-blocked',
                          )}
                        >
                          {hoverVariancePct >= 0 ? '+' : ''}
                          {hoverVariancePct.toFixed(1)}%
                        </span>
                      ) : null}
                    </div>

                    <div className="mt-2 space-y-1 font-mono-tabular text-[11.5px] text-mid">
                      {metric === 'burnup' ? (
                        <>
                          <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-1.5">
                              <span className="size-2 rounded-full bg-plot" />
                              Cumulative
                            </span>
                            <strong className="text-ink">
                              {fmtMoney(currentValues[hoverIdx] ?? 0)}
                            </strong>
                          </div>
                          <div className="flex items-center justify-between gap-4">
                            <span>Day spend</span>
                            <span>{fmtMoney(activePoint.totalUsd)}</span>
                          </div>
                          {budgetRunwayValues[hoverIdx] !== undefined ? (
                            <div className="flex items-center justify-between gap-4 text-muted">
                              <span className="flex items-center gap-1.5">
                                <span className="size-2 rounded-full bg-previous" />
                                Linear pace
                              </span>
                              <span>{fmtMoney(budgetRunwayValues[hoverIdx])}</span>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <div className="flex items-center justify-between gap-4">
                            <span className="flex items-center gap-1.5">
                              <span className="size-2 rounded-full bg-plot" />
                              {metric === 'requests'
                                ? 'Requests'
                                : metric === 'tokens'
                                  ? 'Tokens'
                                  : metric === 'savings'
                                    ? 'Saved'
                                    : 'Spend'}
                            </span>
                            <strong className="text-ink">
                              {metric === 'requests'
                                ? activePoint.requestCount.toLocaleString('en-US')
                                : metric === 'tokens'
                                  ? formatTokens(activePoint.totalTokens)
                                  : metric === 'savings'
                                    ? fmtMoney(
                                        activePoint.cacheSavingsUsd + activePoint.downgradeSavingsUsd,
                                      )
                                    : fmtMoney(activePoint.totalUsd)}
                            </strong>
                          </div>
                          {activePrev && (metric === 'spend' || metric === 'requests') ? (
                            <div className="flex items-center justify-between gap-4 text-muted">
                              <span className="flex items-center gap-1.5">
                                <span className="size-2 rounded-full bg-previous" />
                                Prior ({formatShortDate(activePrev.date)})
                              </span>
                              <span>
                                {metric === 'requests'
                                  ? activePrev.requestCount.toLocaleString('en-US')
                                  : fmtMoney(activePrev.totalUsd)}
                              </span>
                            </div>
                          ) : null}
                          <div className="flex items-center justify-between gap-4 border-t border-line pt-1 text-[11px]">
                            <span>Tokens / Reqs</span>
                            <span>
                              {formatTokens(activePoint.totalTokens)} ·{' '}
                              {activePoint.requestCount.toLocaleString('en-US')}
                            </span>
                          </div>
                          {activePoint.cacheSavingsUsd > 0 ? (
                            <div className="flex items-center justify-between gap-4 text-[11px] text-teal">
                              <span>Cache saved</span>
                              <span>+{fmtMoney(activePoint.cacheSavingsUsd)}</span>
                            </div>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="mt-2 flex justify-between font-mono-tabular text-[11px] text-muted">
                {axisTicks.map((d, i) => (
                  <span key={`${d}-${i}`}>{d}</span>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * DashboardPage
 * -------------------------------------------------------------------------*/

interface DashboardPageProps {
  capabilities?: OpsCapabilities | null;
  approverEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  initialScope?: DashboardScopeSelection | null;
  onScopeChange?: (next: DashboardScopeSelection | null) => void;
  range?: UsageTimeRange;
  onRangeChange?: (next: UsageTimeRange) => void;
  month?: string | null;
  onMonthChange?: (next: string | null) => void;
  telemetrySource?: TelemetrySourceId;
  onTelemetrySourceChange?: (next: TelemetrySourceId) => void;
  onNavigate: (
    section: 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      statusFilter?: 'all' | BudgetStatus;
      gatewayTab?: 'models' | 'console' | 'ops';
      settingsTab?: 'telemetry';
      accessTab?: 'identity' | 'keys' | 'audit';
      auditPlane?: 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
    },
  ) => void;
  onOpenOnboarding?: () => void;
  onPendingTopupsChange?: (count: number) => void;
}

export function DashboardPage({
  capabilities,
  approverEmail,
  userRole = null,
  userTeamId = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  initialScope = null,
  onScopeChange,
  range: controlledRange,
  onRangeChange,
  month: controlledMonth,
  onMonthChange,
  telemetrySource: controlledSource,
  onTelemetrySourceChange,
  onNavigate,
  onOpenOnboarding,
  onPendingTopupsChange,
}: DashboardPageProps) {
  const { pushToast } = useToast();
  const isTeamManager = userRole === 'team_manager';
  const isBuAdmin = userRole === 'bu_admin';
  const canEditPolicy =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';

  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const defaultScopeType: ScopeType = isTeamManager ? 'team' : isBuAdmin ? 'bu' : 'org';
  const defaultScopeId = isTeamManager && userTeamId ? userTeamId : '';
  const [scopeType, setScopeType] = useState<ScopeType>(
    initialScope?.scopeType ?? defaultScopeType,
  );
  const [scopeId, setScopeId] = useState<string>(initialScope?.scopeId ?? defaultScopeId);
  const [scopeLabel, setScopeLabel] = useState<string>(
    isTeamManager ? 'My Team' : isBuAdmin ? 'My Business Unit' : 'Organization',
  );

  const [localRange, setLocalRange] = useState<UsageTimeRange>('14d');
  const [localMonth, setLocalMonth] = useState<string | null>(null);
  const [localSource, setLocalSource] = useState<TelemetrySourceId>('all');
  const range = controlledRange ?? localRange;
  const month = controlledMonth !== undefined ? controlledMonth : localMonth;
  const source = controlledSource ?? localSource;

  const setRange = (next: UsageTimeRange) => {
    setLocalRange(next);
    onRangeChange?.(next);
    setLocalMonth(null);
    onMonthChange?.(null);
  };
  const setMonth = (next: string | null) => {
    setLocalMonth(next);
    onMonthChange?.(next);
  };
  const setSource = (next: TelemetrySourceId) => {
    setLocalSource(next);
    onTelemetrySourceChange?.(next);
  };

  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [dashTab, setDashTab] = useState<DashboardViewTab>(() => {
    if (typeof window === 'undefined') return 'overview';
    const raw = new URLSearchParams(window.location.search).get('dashTab');
    return raw === 'efficiency' || raw === 'tools' || raw === 'simulator' || raw === 'chargeback'
      ? raw
      : 'overview';
  });
  const [activeKpiTab, setActiveKpiTab] = useState<HeroKpiTabId>('spend');
  const [heroMetric, setHeroMetric] = useState<HeroChartMetric>('spend');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('scope');
  const [adoptionTab, setAdoptionTab] = useState<AdoptionCardTab>('funnel');
  const [governanceTab, setGovernanceTab] = useState<GovernanceCardTab>('approvals');
  const [attributionTab, setAttributionTab] = useState<'repo' | 'project'>('repo');
  const [efficiencyData, setEfficiencyData] = useState<FinOpsEfficiencyResponse | null>(null);
  const [loadingEfficiency, setLoadingEfficiency] = useState(false);
  const [efficiencyError, setEfficiencyError] = useState<string | null>(null);
  const [chargebackData, setChargebackData] = useState<ChargebackReportResponse | null>(null);
  const [digestPreview, setDigestPreview] = useState<FinOpsDigestPayload | null>(null);
  const [loadingChargeback, setLoadingChargeback] = useState(false);
  const [chargebackError, setChargebackError] = useState<string | null>(null);
  const [toolsData, setToolsData] = useState<ExtendedToolUsageAnalyticsResponse | null>(null);
  const [loadingTools, setLoadingTools] = useState(false);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolCategoryFilter, setToolCategoryFilter] = useState<'all' | ToolCategory>('all');
  const [toolSourceFilter, setToolSourceFilter] = useState<'all' | ToolTelemetrySource>('all');
  const [toolSearch, setToolSearch] = useState('');
  const [toolSortBy, setToolSortBy] = useState<
    'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc'
  >('invocations_desc');
  const [toolPage, setToolPage] = useState(1);
  const [toolPageSize, setToolPageSize] = useState(25);
  const [deepOpen, setDeepOpen] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(DEEP_TELEMETRY_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  // Server-paginated breakdown table state (1,000+ user ready)
  const [childSearch, setChildSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [childSort, setChildSort] = useState<ChildSort>('spend_desc');
  const [childPage, setChildPage] = useState(1);
  const [childPageSize, setChildPageSize] = useState(25);

  // Server-paginated Top Spenders leaderboard state (Workstream 6B)
  const [topSpenders, setTopSpenders] = useState<TopSpendersLeaderboardResponse | null>(null);
  const [loadingTopSpenders, setLoadingTopSpenders] = useState(false);
  const [topSpendersError, setTopSpendersError] = useState<string | null>(null);
  const [topSpendersSearch, setTopSpendersSearch] = useState('');
  const [debouncedTopSpendersSearch, setDebouncedTopSpendersSearch] = useState('');
  const [topSpendersSort, setTopSpendersSort] = useState<TopSpendersSort>('spend_desc');
  const [topSpendersPage, setTopSpendersPage] = useState(1);
  const [topSpendersPageSize, setTopSpendersPageSize] = useState(10);
  const [exportingTopSpendersCsv, setExportingTopSpendersCsv] = useState(false);
  const topSpendersAbortRef = useRef<AbortController | null>(null);

  const [data, setData] = useState<ExtendedTokenUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const breakdownSectionRef = useRef<HTMLElement | null>(null);

  const monthOptions = useMemo(() => buildRecentMonthOptions(12), []);

  useEffect(() => {
    try {
      window.localStorage.setItem(DEEP_TELEMETRY_STORAGE_KEY, deepOpen ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
  }, [deepOpen]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(childSearch.trim());
      setChildPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [childSearch]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedTopSpendersSearch(topSpendersSearch.trim());
      setTopSpendersPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [topSpendersSearch]);

  const addressHadScope = useRef(false);
  useEffect(() => {
    if (!initialScope) {
      // After the Back button the address may no longer name a unit, team or person. Follow it.
      if (addressHadScope.current) {
        addressHadScope.current = false;
        setScopeType(defaultScopeType);
        setScopeId(defaultScopeId);
        setChildPage(1);
        setTopSpendersPage(1);
      }
      return;
    }
    addressHadScope.current = true;
    if (isTeamManager && (initialScope.scopeType === 'org' || initialScope.scopeType === 'bu')) {
      setScopeType('team');
      if (userTeamId) setScopeId(userTeamId);
      return;
    }
    setScopeType(initialScope.scopeType);
    setScopeId(initialScope.scopeId);
    setChildPage(1);
  }, [initialScope, isTeamManager, userTeamId, defaultScopeType, defaultScopeId]);

  const loadStructure = useCallback(async () => {
    try {
      const [h, m] = await Promise.all([
        getHierarchy({ includeUsers: false }),
        getModels().catch(() => []),
      ]);
      setTree(h);
      setModels(m);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadStructure();
  }, [loadStructure]);

  const loadDashboard = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (silent || data !== null) setRefreshing(true);
      else setLoading(true);
      setError(null);

      try {
        const res = await getUsageAnalytics(
          {
            scopeType: scopeId ? scopeType : undefined,
            scopeId: scopeId || undefined,
            range,
            month: month || undefined,
            source,
            provider,
            childSearch: debouncedSearch || undefined,
            childSort,
            childPage,
            childPageSize,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(res);
        setScopeLabel(res.scope.scopeName);
        // The scope the server picked stays in `data.scope`. Copying it into the request state would
        // change every loader below and send each request a second time for the same data.
        if (res.guardrails) {
          onPendingTopupsChange?.(res.guardrails.pendingTopupsCount);
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load dashboard telemetry');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      scopeType,
      scopeId,
      range,
      month,
      source,
      provider,
      debouncedSearch,
      childSort,
      childPage,
      childPageSize,
      onPendingTopupsChange,
    ],
  );

  useEffect(() => {
    void loadDashboard(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadDashboard]);

  // Sync dashTab to URL query parameter
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (dashTab === 'overview') params.delete('dashTab');
    else params.set('dashTab', dashTab);
    params.delete('sort'); // Belongs to the People Directory, see `onNavigateGuardrail`.
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', nextUrl);
  }, [dashTab]);

  const loadEfficiency = useCallback(async () => {
    setLoadingEfficiency(true);
    setEfficiencyError(null);
    try {
      const res = await getFinOpsEfficiency({
        scopeType: scopeId ? scopeType : undefined,
        scopeId: scopeId || undefined,
        range,
        month: month || undefined,
        source,
        provider,
      });
      setEfficiencyData(res);
    } catch (err) {
      setEfficiencyError(
        err instanceof Error ? err.message : 'Failed to load FinOps efficiency telemetry',
      );
    } finally {
      setLoadingEfficiency(false);
    }
  }, [scopeType, scopeId, range, month, source, provider]);

  const loadTopSpenders = useCallback(async () => {
    topSpendersAbortRef.current?.abort();
    const controller = new AbortController();
    topSpendersAbortRef.current = controller;
    setLoadingTopSpenders(true);
    setTopSpendersError(null);
    try {
      const res = await getTopSpenders(
        {
          scopeType: scopeId ? scopeType : undefined,
          scopeId: scopeId || undefined,
          range,
          month: month || undefined,
          source,
          search: debouncedTopSpendersSearch || undefined,
          sortBy: topSpendersSort,
          page: topSpendersPage,
          pageSize: topSpendersPageSize,
        },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        setTopSpenders(res);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
      setTopSpendersError(
        err instanceof Error ? err.message : 'Unable to load top spenders leaderboard',
      );
    } finally {
      if (!controller.signal.aborted) {
        setLoadingTopSpenders(false);
      }
    }
  }, [
    scopeType,
    scopeId,
    range,
    month,
    source,
    debouncedTopSpendersSearch,
    topSpendersSort,
    topSpendersPage,
    topSpendersPageSize,
  ]);

  useEffect(() => {
    if (dashTab === 'overview') {
      void loadTopSpenders();
    }
    return () => {
      topSpendersAbortRef.current?.abort();
    };
  }, [dashTab, loadTopSpenders]);

  const loadChargeback = useCallback(async () => {
    setLoadingChargeback(true);
    setChargebackError(null);
    try {
      const cbRange: UsageTimeRange = month ? 'mtd' : range === 'last_month' ? 'last_month' : 'mtd';
      const cbScopeType: 'org' | 'bu' | 'team' =
        scopeType === 'team' ? 'team' : scopeType === 'bu' ? 'bu' : 'org';
      const cbScopeId = cbScopeType === 'org' ? undefined : scopeId || undefined;
      const [cb, dg] = await Promise.all([
        getFinOpsChargeback({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: cbRange,
          month: month || undefined,
          source,
          provider,
        }),
        getFinOpsDigestPreview({
          scopeType: cbScopeType,
          scopeId: cbScopeId,
          range: cbRange,
          month: month || undefined,
        }).catch(() => null),
      ]);
      setChargebackData(cb);
      setDigestPreview(dg);
    } catch (err) {
      setChargebackError(err instanceof Error ? err.message : 'Failed to load chargeback report');
    } finally {
      setLoadingChargeback(false);
    }
  }, [scopeType, scopeId, range, month, source, provider]);

  const loadTools = useCallback(async () => {
    setLoadingTools(true);
    setToolsError(null);
    try {
      const res = await getToolUsageAnalytics({
        scopeType: scopeId ? scopeType : undefined,
        scopeId: scopeId || undefined,
        range,
        month: month || undefined,
        toolCategory: toolCategoryFilter,
        telemetrySource: toolSourceFilter,
        search: toolSearch.trim() || undefined,
        sortBy: toolSortBy,
        page: toolPage,
        pageSize: toolPageSize,
      });
      setToolsData(res);
    } catch (err) {
      setToolsError(err instanceof Error ? err.message : 'Failed to load tool usage telemetry');
    } finally {
      setLoadingTools(false);
    }
  }, [
    scopeType,
    scopeId,
    range,
    month,
    toolCategoryFilter,
    toolSourceFilter,
    toolSearch,
    toolSortBy,
    toolPage,
    toolPageSize,
  ]);

  useEffect(() => {
    if (dashTab === 'efficiency' || dashTab === 'simulator') {
      void loadEfficiency();
    } else if (dashTab === 'chargeback') {
      void loadChargeback();
    } else if (dashTab === 'tools') {
      const t = window.setTimeout(() => {
        void loadTools();
      }, 100);
      return () => window.clearTimeout(t);
    }
  }, [dashTab, loadEfficiency, loadChargeback, loadTools]);

  function handleSelectKpiTab(id: string) {
    const nextId = id as HeroKpiTabId;
    setActiveKpiTab(nextId);
    if (nextId === 'spend') {
      setHeroMetric((prev) => (prev === 'burnup' || prev === 'anatomy' ? prev : 'spend'));
    } else if (nextId === 'savings') {
      setHeroMetric('savings');
    } else if (nextId === 'adoption') {
      setHeroMetric('tokens');
    } else if (nextId === 'guardrails') {
      setHeroMetric('requests');
    }
  }

  function handleSelectHeroMetric(next: HeroChartMetric) {
    setHeroMetric(next);
    if (next === 'spend' || next === 'burnup' || next === 'anatomy') {
      setActiveKpiTab('spend');
    } else if (next === 'savings') {
      setActiveKpiTab('savings');
    } else if (next === 'tokens') {
      setActiveKpiTab('adoption');
    } else if (next === 'requests') {
      setActiveKpiTab('guardrails');
    }
  }

  function scrollToBreakdown(tab: BreakdownTab) {
    setBreakdownTab(tab);
    breakdownSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function openPolicyByScope(targetType: ScopeType, targetId: string) {
    if (!tree) return;
    const primaryOrg = tree.organizations[0];
    if (!primaryOrg) return;
    if (targetType === 'org') {
      setPolicyTarget({
        scopeType: 'org',
        scopeId: primaryOrg.orgId,
        scopeName: primaryOrg.name,
        policy: primaryOrg.policy,
        monthlySpendUsd: primaryOrg.monthlySpendUsd,
        activeTopupUsd: primaryOrg.activeTopupUsd,
        parentLimitUsd: null,
      });
      return;
    }
    if (targetType === 'bu') {
      const bu = primaryOrg.businessUnits.find((b) => b.buId === targetId);
      if (!bu) return;
      setPolicyTarget({
        scopeType: 'bu',
        scopeId: bu.buId,
        scopeName: bu.name,
        policy: bu.policy,
        monthlySpendUsd: bu.monthlySpendUsd,
        activeTopupUsd: bu.activeTopupUsd,
        parentLimitUsd: primaryOrg.policy.monthlyUncapped ? null : primaryOrg.effectiveLimitUsd,
      });
      return;
    }
    if (targetType === 'team') {
      for (const bu of primaryOrg.businessUnits) {
        const tm = bu.teams.find((t) => t.teamId === targetId);
        if (tm) {
          setPolicyTarget({
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            policy: tm.policy,
            monthlySpendUsd: tm.monthlySpendUsd,
            activeTopupUsd: tm.activeTopupUsd,
            parentLimitUsd: bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd,
          });
          return;
        }
      }
    }
    onNavigate('budgets', { budgetsTab: 'people' });
  }

  function applyScope(nextType: ScopeType, nextId: string, nextLabel?: string) {
    if (isTeamManager && (nextType === 'org' || nextType === 'bu')) return;
    if (isBuAdmin && nextType === 'org') return;
    setScopeType(nextType);
    setScopeId(nextId);
    if (nextLabel) setScopeLabel(nextLabel);
    setChildPage(1);
    setChildSearch('');
    setTopSpendersPage(1);
    onScopeChange?.({ scopeType: nextType, scopeId: nextId });
  }

  function handlePickerChange(next: ScopeSelection) {
    applyScope(next.scopeType, next.scopeId, next.label);
  }

  function handleDrillRow(row: ScopeUsageRow) {
    if (row.scopeType === 'surface') return;
    applyScope(row.scopeType, row.scopeId, row.scopeName);
  }

  function handleOpenRowPolicy(row: ScopeUsageRow) {
    if (!tree || row.scopeType === 'surface') return;
    const primaryOrg = tree.organizations[0];
    if (!primaryOrg) return;
    if (row.scopeType === 'bu') {
      const bu = primaryOrg.businessUnits.find((b) => b.buId === row.scopeId);
      if (!bu) return;
      setPolicyTarget({
        scopeType: 'bu',
        scopeId: bu.buId,
        scopeName: bu.name,
        policy: bu.policy,
        monthlySpendUsd: bu.monthlySpendUsd,
        activeTopupUsd: bu.activeTopupUsd,
        parentLimitUsd: primaryOrg.policy.monthlyUncapped ? null : primaryOrg.effectiveLimitUsd,
      });
    } else if (row.scopeType === 'team') {
      for (const bu of primaryOrg.businessUnits) {
        const tm = bu.teams.find((t) => t.teamId === row.scopeId);
        if (tm) {
          setPolicyTarget({
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            policy: tm.policy,
            monthlySpendUsd: tm.monthlySpendUsd,
            activeTopupUsd: tm.activeTopupUsd,
            parentLimitUsd: bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd,
          });
          return;
        }
      }
    } else if (row.scopeType === 'user') {
      onNavigate('budgets', { budgetsTab: 'people' });
    }
  }

  async function handleQuickDecision(requestId: string, decision: 'approved' | 'rejected') {
    setDecidingId(requestId);
    try {
      await decideTopUp(requestId, {
        decision,
        ...(approverEmail ? { approverEmail } : {}),
        decisionNote:
          decision === 'approved' ? 'Approved from Dashboard' : 'Rejected from Dashboard',
      });
      pushToast({
        variant: decision === 'approved' ? 'success' : 'info',
        title: decision === 'approved' ? 'Top-up approved' : 'Top-up rejected',
        description:
          decision === 'approved'
            ? 'Temporary headroom synced across gateway nodes.'
            : 'Existing budget ceiling remains active.',
      });
      await loadDashboard(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Decision failed',
        description: err instanceof Error ? err.message : 'Unable to process request',
      });
    } finally {
      setDecidingId(null);
    }
  }

  async function handleQuickAckAlert(alertId: string) {
    setAckingAlertId(alertId);
    try {
      await acknowledgeBudgetAlert(alertId);
      pushToast({ variant: 'success', title: 'Alert acknowledged' });
      await loadDashboard(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Acknowledge failed',
        description: err instanceof Error ? err.message : 'Unable to acknowledge alert',
      });
    } finally {
      setAckingAlertId(null);
    }
  }

  async function handleExportTopSpendersCsv() {
    if (!data) return;
    setExportingTopSpendersCsv(true);
    try {
      const exportUrl = buildTopSpendersCsvUrl({
        scopeType: data.scope.scopeType,
        scopeId: data.scope.scopeId,
        range,
        month: month || undefined,
        source,
        search: debouncedTopSpendersSearch || undefined,
        sortBy: topSpendersSort,
      });
      const res = await fetch(exportUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agy-top-spenders-${data.scope.scopeType}-${month || data.range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: 'Top Spenders CSV downloaded',
        description: `Exported top spenders leaderboard for ${data.scope.scopeName}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'CSV export failed',
        description: err instanceof Error ? err.message : 'Unable to export Top Spenders CSV',
      });
    } finally {
      setExportingTopSpendersCsv(false);
    }
  }

  async function handleExportCsv() {
    if (!data) return;
    setExportingCsv(true);
    try {
      const exportUrl = buildUsageExportCsvUrl({
        scopeType: data.scope.scopeType,
        scopeId: data.scope.scopeId,
        range,
        month: month || undefined,
        source,
        provider,
      });
      const res = await fetch(exportUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const csvText = await res.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agy-finops-${data.scope.scopeType}-${month || data.range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: 'Chargeback CSV downloaded',
        description: `Usage and savings for ${data.scope.scopeName}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'CSV export failed',
        description: err instanceof Error ? err.message : 'Unable to export CSV',
      });
    } finally {
      setExportingCsv(false);
    }
  }

  if (loading && !data) return <LoadingLedger rows={5} />;
  if (error && !data) {
    return <ErrorBanner message={error} onRetry={() => void loadDashboard(false)} />;
  }
  if (!data) return null;

  const { summary, forecast, scope, roi, adoption, guardrails, previousPeriod, reconciliation } = data;
  const effectiveTimezone = data.timezone ?? 'UTC';
  const breadcrumbs = scope.breadcrumbs ?? [
    { scopeType: scope.scopeType, scopeId: scope.scopeId, scopeName: scope.scopeName },
  ];
  const allowedScopeTypes: ScopeType[] = isTeamManager
    ? ['team', 'user']
    : isBuAdmin
      ? ['bu', 'team', 'user']
      : ['org', 'bu', 'team', 'user'];

  const degradedSources = (data.sourceHealth ?? []).filter((s) => s.status === 'degraded');
  const pagination = data.childPagination ?? {
    page: 1,
    pageSize: data.byChildScope.length || 25,
    total: data.byChildScope.length,
    totalPages: 1,
  };

  const childHeaderLabel =
    data.childScopeType === 'bu'
      ? 'Business units'
      : data.childScopeType === 'team'
        ? 'Teams'
        : data.childScopeType === 'user'
          ? 'Engineers'
          : 'Client surfaces';

  const pendingTopups = data.pendingTopups ?? [];
  const recentAlerts = data.recentAlerts ?? [];
  const unackedAlertsCount = recentAlerts.filter((a) => !a.acknowledged).length;
  const isUserScope = scope.scopeType === 'user';
  const showAdoptionColumns = data.childScopeType === 'bu' || data.childScopeType === 'team';
  const isScopeUncapped = Boolean(
    scope.monthlyUncapped ||
      forecast.monthlyUncapped ||
      (scope as { uncapped?: boolean }).uncapped,
  );
  const isHistoricalWindow = Boolean(month || range === 'last_month');
  const isRollingWindow = !isHistoricalWindow && range !== 'mtd';
  const hasRequests = summary.requestCount > 0;
  // The activity heatmap covers 90 days, so it can have data when the chosen period has none.
  const hasRecentActivity =
    hasRequests || (data.activityHeatmap ?? []).some((day) => day.requests > 0);
  const activePeopleCount = adoption?.activeUsersCount ?? summary.activeUsersCount;
  const nearCap: NearCapCounts = {
    teams: guardrails?.nearCapTeamsCount ?? 0,
    people: guardrails?.nearCapPeopleCount ?? guardrails?.nearCapCount ?? 0,
  };
  const savingsRealisedUsd = summary.cacheSavingsUsd + summary.downgradeSavingsUsd;
  // The API leaves these empty until an admin has entered the organization's own seat price.
  const seatComparison: SeatComparison | null =
    roi &&
    hasRequests &&
    roi.seatBenchmarkUsdPerUser > 0 &&
    typeof roi.equivalentSeatCostUsd === 'number' &&
    typeof roi.paygVsSeatsSavingsUsd === 'number'
      ? {
          seatPriceUsd: roi.seatBenchmarkUsdPerUser,
          seatCostUsd: roi.equivalentSeatCostUsd,
          differenceUsd: roi.paygVsSeatsSavingsUsd,
          activePeople: activePeopleCount,
        }
      : null;
  const activeCurrencyCode: DisplayCurrency = capabilities?.displayCurrency ?? 'USD';
  const activeExchangeRate =
    typeof capabilities?.exchangeRateToUsd === 'number' &&
    Number.isFinite(capabilities.exchangeRateToUsd) &&
    capabilities.exchangeRateToUsd > 0
      ? capabilities.exchangeRateToUsd
      : 1;
  const fmtMoney = (usd: number | null | undefined, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: activeCurrencyCode,
      rate: activeExchangeRate,
      decimals,
    });
  const kpiPrimarySpendUsd = isHistoricalWindow ? summary.totalUsd : forecast.mtdSpendUsd;
  const formattedPrimarySpend = fmtMoney(
    kpiPrimarySpendUsd,
    activeCurrencyCode === 'USD' ? (kpiPrimarySpendUsd < 10 ? 2 : 0) : undefined,
  );

  // One forecast for the whole page: the amount, and the range it will probably land in.
  const fmtForecast = (usd: number) =>
    fmtMoney(
      usd,
      usd * activeExchangeRate < 10 && activeCurrencyCode !== 'JPY' && activeCurrencyCode !== 'IDR'
        ? 2
        : 0,
    );
  const monthEndForecast =
    isHistoricalWindow || !(forecast.projectedEomUsd > 0)
      ? null
      : {
          amount: fmtForecast(forecast.projectedEomUsd),
          likely:
            typeof forecast.p10EomUsd === 'number' &&
            typeof forecast.p90EomUsd === 'number' &&
            fmtForecast(forecast.p10EomUsd) !== fmtForecast(forecast.p90EomUsd)
              ? `Likely ${fmtForecast(forecast.p10EomUsd)} to ${fmtForecast(forecast.p90EomUsd)}`
              : null,
        };
  const lastChartDate = data.dailySeries[data.dailySeries.length - 1]?.date;

  function describeSpendOutlook(): string {
    if (isHistoricalWindow) return `${summary.requestCount.toLocaleString('en-US')} requests`;
    if (!isScopeUncapped) {
      if (scope.utilizationPct !== null && scope.utilizationPct >= 100) return 'Cap reached';
      if (forecast.projectedHardStopDate) {
        return `Reaches the cap around ${formatShortDate(forecast.projectedHardStopDate)}`;
      }
      if (forecast.projectedDowngradeDate) {
        return forecast.projectedDowngradeDate === lastChartDate
          ? 'Lower-cost models start now'
          : `Lower-cost models start around ${formatShortDate(forecast.projectedDowngradeDate)}`;
      }
    }
    return monthEndForecast
      ? `Month-end forecast ${monthEndForecast.amount}`
      : 'No spend this month yet';
  }

  // 4-Up Attached KPI Tab Strip Items (Preline Analytics Hero)
  const spendPriorDeltaPct =
    previousPeriod && previousPeriod.spendUsd > 0
      ? ((summary.totalUsd - previousPeriod.spendUsd) / previousPeriod.spendUsd) * 100
      : null;
  // The card shows month to date, so a change over 14 or 90 days does not belong next to it.
  const cardSpendDeltaPct = isRollingWindow ? null : spendPriorDeltaPct;

  const adoptionPriorDeltaPct =
    !isUserScope && previousPeriod && previousPeriod.activeUsers > 0
      ? (((adoption?.activeUsersCount ?? summary.activeUsersCount) - previousPeriod.activeUsers) /
          previousPeriod.activeUsers) *
        100
      : null;

  const kpiTabItems: AttachedKpiTabItem[] = [
    {
      id: 'spend',
      label: isHistoricalWindow ? 'Period Spend' : 'MTD Spend vs. Cap',
      icon: <Wallet className="size-4" strokeWidth={1.75} aria-hidden="true" />,
      value: formattedPrimarySpend,
      badge: isScopeUncapped
        ? 'Uncapped'
        : !isHistoricalWindow && scope.utilizationPct !== null
          ? formatPercent(scope.utilizationPct, 1)
          : undefined,
      delta:
        cardSpendDeltaPct !== null ? `${Math.abs(cardSpendDeltaPct).toFixed(1)}%` : undefined,
      deltaDirection:
        cardSpendDeltaPct !== null
          ? cardSpendDeltaPct >= 0
            ? 'up'
            : 'down'
          : 'flat',
      deltaPositive: cardSpendDeltaPct !== null ? cardSpendDeltaPct <= 0 : undefined,
      subtext: describeSpendOutlook(),
    },
    {
      id: 'savings',
      label: 'Savings realised',
      icon: <Sparkles className="size-4" strokeWidth={1.75} aria-hidden="true" />,
      value: hasRequests
        ? fmtMoney(
            savingsRealisedUsd,
            activeCurrencyCode === 'USD' ? (savingsRealisedUsd < 10 ? 2 : 0) : undefined,
          )
        : NO_DATA,
      badge: hasRequests && roi ? `${roi.effectiveDiscountPct.toFixed(0)}% saved` : undefined,
      delta: hasRequests ? `${formatPercent(summary.cacheHitRatePct, 0)} cached` : undefined,
      deltaDirection: hasRequests && savingsRealisedUsd > 0 ? 'up' : 'flat',
      deltaPositive: hasRequests && savingsRealisedUsd > 0 ? true : undefined,
      subtext: hasRequests
        ? `Cache ${fmtMoney(summary.cacheSavingsUsd)} · Downgrades ${fmtMoney(summary.downgradeSavingsUsd)}`
        : NO_DATA_HINT,
    },
    {
      id: 'adoption',
      label: isUserScope ? 'Cost / Request' : 'Adoption & Cost / Dev',
      icon: <Users className="size-4" strokeWidth={1.75} aria-hidden="true" />,
      value: !hasRequests
        ? NO_DATA
        : isUserScope
          ? fmtMoney(summary.avgCostPerRequestUsd, activeCurrencyCode === 'USD' ? 4 : undefined)
          : adoption && adoption.provisionedUsersCount > 0
            ? formatShare(adoption.adoptionRatePct)
            : NO_DATA,
      badge: !hasRequests
        ? undefined
        : isUserScope
          ? `${data.engagement?.activeDays ?? 0}d active`
          : adoption
            ? `${adoption.activeUsersCount.toLocaleString('en-US')} / ${adoption.provisionedUsersCount.toLocaleString('en-US')}`
            : undefined,
      delta:
        hasRequests && adoptionPriorDeltaPct !== null
          ? `${Math.abs(adoptionPriorDeltaPct).toFixed(0)}%`
          : undefined,
      deltaDirection:
        adoptionPriorDeltaPct !== null
          ? adoptionPriorDeltaPct >= 0
            ? 'up'
            : 'down'
          : 'flat',
      deltaPositive: adoptionPriorDeltaPct !== null ? adoptionPriorDeltaPct >= 0 : undefined,
      subtext: !hasRequests
        ? NO_DATA_HINT
        : isUserScope
          ? `${summary.requestCount.toLocaleString('en-US')} reqs · ${formatTokens(summary.totalTokens)} tok`
          : `Avg ${fmtMoney(adoption?.avgSpendPerActiveUserUsd ?? summary.avgCostPerActiveUserUsd)} / dev · ${formatTokens(summary.totalTokens)} tok`,
    },
    {
      id: 'guardrails',
      label: 'Guardrails & Approvals',
      icon: <ShieldAlert className="size-4" strokeWidth={1.75} aria-hidden="true" />,
      value: `${guardrails?.blockedCount ?? 0} Blocked`,
      badge: `${guardrails?.downgradedCount ?? 0} downgraded`,
      delta: `${guardrails?.pendingTopupsCount ?? 0} pending`,
      deltaDirection:
        (guardrails?.blockedCount ?? 0) > 0 || (guardrails?.downgradedCount ?? 0) > 0
          ? 'down'
          : 'flat',
      deltaPositive: hasRequests
        ? (guardrails?.blockedCount ?? 0) === 0 && (guardrails?.downgradedCount ?? 0) === 0
        : undefined,
      subtext: describeNearCap(nearCap),
    },
  ];

  // Row 2 Left: BarOverlayLeaderboard rows for Top Models
  const maxModelShare = Math.max(1, ...data.byModel.map((m) => m.sharePct));
  const modelLeaderboardRows: BarOverlayLeaderboardRow[] = data.byModel.slice(0, 6).map((m) => ({
    id: m.modelId,
    label: m.displayName,
    icon: <ModelVendorIcon provider={m.provider} modelId={m.modelId} size={15} />,
    sharePct: (m.sharePct / maxModelShare) * 100,
    primaryValue: fmtMoney(
      m.totalUsd,
      activeCurrencyCode === 'USD' ? (m.totalUsd < 10 ? 2 : 0) : undefined,
    ),
    secondaryValue: `${m.sharePct.toFixed(0)}%`,
    onClick: () => scrollToBreakdown('model'),
  }));

  // Row 2 Right: BarOverlayLeaderboard rows for Business Units / Child Scopes
  const childSpendSum = Math.max(
    0.000001,
    data.byChildScope.reduce((acc, r) => acc + r.totalUsd, 0),
  );
  const maxChildSpend = Math.max(0.000001, ...data.byChildScope.map((r) => r.totalUsd));
  const scopeLeaderboardRows: BarOverlayLeaderboardRow[] = data.byChildScope
    .slice(0, 5)
    .map((row) => ({
      id: row.scopeId,
      label: row.scopeName,
      sublabel: row.costCenter ? row.costCenter : undefined,
      sharePct: (row.totalUsd / maxChildSpend) * 100,
      primaryValue: fmtMoney(
        row.totalUsd,
        activeCurrencyCode === 'USD' ? (row.totalUsd < 10 ? 2 : 0) : undefined,
      ),
      secondaryValue:
        row.utilizationPct !== null && !row.monthlyUncapped
          ? `${Math.round(row.utilizationPct)}% cap`
          : `${Math.round((row.totalUsd / childSpendSum) * 100)}%`,
      onClick: row.scopeType !== 'surface' ? () => handleDrillRow(row) : undefined,
    }));

  const cappedScopesForMeters = data.byChildScope
    .filter((r) => !r.monthlyUncapped && r.utilizationPct !== null && r.effectiveLimitUsd !== null)
    .slice(0, 3);

  // User-scope Client Surfaces BarOverlayLeaderboard rows
  const maxSurfaceShare = Math.max(1, ...data.bySurface.map((s) => s.sharePct));
  const surfaceLeaderboardRows: BarOverlayLeaderboardRow[] = data.bySurface.slice(0, 5).map((s) => ({
    id: s.clientSurface,
    label: s.clientSurface,
    sharePct: (s.sharePct / maxSurfaceShare) * 100,
    primaryValue: fmtMoney(s.totalUsd),
    secondaryValue: `${s.sharePct.toFixed(0)}%`,
  }));

  // Cache Efficiency Gauge segments (Preline CRM SemiCircleArcGauge — arc matches exact cacheHitRatePct)
  const totalInputTokens = summary.uncachedInputTokens + summary.cachedInputTokens;
  const hasInputTokens = totalInputTokens > 0;
  const hasOutcomes =
    (data.aiCoeOutcomes?.completedRequests ?? 0) + (data.aiCoeOutcomes?.erroredRequests ?? 0) > 0;
  const cacheTargetPct = data.cacheTargetPct ?? 70;
  const cacheTargetGap = summary.cacheHitRatePct - cacheTargetPct;
  const cacheGaugeSegments = [
    {
      label: 'Cached input',
      value: `${formatTokens(summary.cachedInputTokens)} tok`,
      sharePct: Math.max(0, summary.cacheHitRatePct),
      color: 'var(--plot)',
    },
    {
      label: 'Uncached input',
      value: `${formatTokens(summary.uncachedInputTokens)} tok`,
      sharePct: 0,
      color: 'var(--previous)',
    },
    {
      label: 'Cache savings',
      value: fmtMoney(summary.cacheSavingsUsd),
      sharePct: 0,
      color: 'var(--chart-cyan)',
    },
    {
      label: 'Downgrade saved',
      value: fmtMoney(summary.downgradeSavingsUsd),
      sharePct: 0,
      color: 'var(--blue-3)',
    },
  ];

  return (
    <div
      className={cn('space-y-5 transition-opacity duration-150', refreshing && 'opacity-75')}
      data-testid="dashboard-page"
    >
      {/* Preline Analytics Header + Toolbar + Underline Tabs */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2.5">
            <h1 className="text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink">
              Dashboard
            </h1>

            <AsyncScopePicker
              tree={tree}
              value={{
                scopeType: scope.scopeType,
                scopeId: scope.scopeId,
                label: scopeLabel,
              }}
              allowedScopeTypes={allowedScopeTypes}
              userTeamId={isTeamManager ? userTeamId : null}
              onChange={handlePickerChange}
            />

            {scope.clamped ? (
              <span className="rounded-full border border-line bg-well px-2.5 py-0.5 text-[11px] font-medium text-mid">
                Role-scoped
              </span>
            ) : null}

            {scope.costCenter ? (
              <span className="rounded-full border border-line bg-card px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-muted">
                {scope.costCenter}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isOrgAdmin &&
            !onboardingCompleted &&
            capabilities?.authMode !== 'gcp_identity' &&
            capabilities?.authMode !== 'oidc_sso' &&
            onOpenOnboarding ? (
              <button
                type="button"
                id="dashboard-resume-onboarding"
                onClick={onOpenOnboarding}
                className="ledger-btn-primary h-9 text-xs"
              >
                Finish setup
              </button>
            ) : null}

            {/* Timeframe Pills */}
            <div
              role="group"
              aria-label="Dashboard timeframe"
              className="inline-flex h-9 max-w-full items-center overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well p-0.5 text-xs"
            >
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  id={`dashboard-range-${opt.id}`}
                  data-testid={`dashboard-range-${opt.id}`}
                  onClick={() => setRange(opt.id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-md px-2 py-1 font-medium transition-colors',
                    !month && range === opt.id
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Historical Month Picker (YYYY-MM) */}
            <label className="relative flex h-9 items-center gap-1.5 rounded-lg border border-line bg-card px-2.5 text-xs font-medium text-mid transition-colors hover:border-line-strong">
              <Calendar className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
              <select
                id="dashboard-month-select"
                aria-label="Select billing month"
                value={month ?? ''}
                onChange={(e) => setMonth(e.target.value || null)}
                className="cursor-pointer appearance-none bg-transparent pr-1 text-xs font-medium text-ink focus:outline-none"
              >
                <option value="">Month…</option>
                {monthOptions.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            {/* Provider Filter */}
            <select
              id="dashboard-provider-filter"
              aria-label="Filter model provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderFilter)}
              className="h-9 rounded-lg border border-line bg-card px-2.5 text-xs font-medium text-ink focus:border-plot focus:outline-none"
            >
              <option value="all">All providers</option>
              <option value="google">1P Gemini</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
              <option value="xai">xAI Grok</option>
            </select>

            {/* Data Health & Source Filter Popover */}
            <TelemetryHealthPopover
              activeSource={source}
              onSelectSource={(next) => {
                setSource(next);
                setChildPage(1);
              }}
              sourceHealth={data.sourceHealth}
              customVsLitellmDriftPct={data.customVsLitellmDriftPct}
              reconciliationStatus={reconciliation?.status}
              onOpenTelemetrySettings={
                isOrgAdmin || isBuAdmin
                  ? () => onNavigate('gateway', { gatewayTab: 'ops', settingsTab: 'telemetry' })
                  : undefined
              }
            />

            {/* Executive Report (HTML) Export */}
            <a
              href={buildExecutiveReportUrl({
                scopeType: scope.scopeType,
                scopeId: scope.scopeId,
                range,
                month: month || undefined,
                format: 'html',
              })}
              target="_blank"
              rel="noopener noreferrer"
              id="dashboard-executive-report"
              data-testid="dashboard-executive-report"
              title="Open print-ready Executive FinOps Report (HTML)"
              className="ledger-btn-secondary h-9 text-xs"
            >
              <FileText className="size-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Report
            </a>

            {/* Unpaginated Chargeback CSV Export */}
            <button
              type="button"
              id="dashboard-export-csv"
              data-testid="dashboard-export-csv"
              disabled={exportingCsv}
              onClick={() => void handleExportCsv()}
              className="ledger-btn-secondary h-9 text-xs"
            >
              <DownloadIcon size={14} />
              {exportingCsv ? 'Exporting…' : 'CSV'}
            </button>

            <button
              type="button"
              id="dashboard-refresh-btn"
              onClick={() => {
                void loadDashboard(true);
                if (dashTab === 'overview') void loadTopSpenders();
                if (dashTab === 'efficiency' || dashTab === 'simulator') void loadEfficiency();
                if (dashTab === 'chargeback') void loadChargeback();
                if (dashTab === 'tools') void loadTools();
              }}
              disabled={refreshing || loadingEfficiency || loadingChargeback || loadingTools}
              aria-label="Refresh dashboard"
              className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <RefreshCwIcon
                size={15}
                spinning={refreshing || loadingEfficiency || loadingChargeback || loadingTools}
              />
            </button>
          </div>
        </div>

        {/* Crisp Preline Underline Tab Bar */}
        <div className="border-b border-line">
          <div
            role="tablist"
            aria-label="FinOps dashboard section"
            className="-mb-px flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
          >
            {(
              [
                ['overview', 'Overview'],
                ['efficiency', 'Efficiency & Waste'],
                ['tools', 'Tools & Agent'],
                ['simulator', 'What-If Simulator'],
                ['chargeback', 'Chargeback & FOCUS'],
              ] as const
            ).map(([id, label]) => {
              const active = dashTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  id={`dashboard-subtab-${id}`}
                  data-testid={`dashboard-subtab-${id}`}
                  role="tab"
                  aria-selected={active}
                  onClick={() => setDashTab(id)}
                  className={cn(
                    'shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40',
                    active
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent font-medium text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Interactive Scope Breadcrumb + Quiet Billing Timestamp */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <nav aria-label="Scope breadcrumb" className="flex flex-wrap items-center gap-1 text-mid">
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <span
                  key={`${crumb.scopeType}-${crumb.scopeId}`}
                  className="inline-flex items-center gap-1"
                >
                  {idx > 0 ? (
                    <ChevronRight className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  ) : null}
                  {isLast ? (
                    <span className="font-semibold text-ink">{crumb.scopeName}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => applyScope(crumb.scopeType, crumb.scopeId, crumb.scopeName)}
                      className="rounded px-1 py-0.5 transition-colors hover:bg-well hover:text-ink"
                    >
                      {crumb.scopeName}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>

          <span
            className="inline-flex items-center gap-1.5 text-[11.5px] text-muted tabular-nums-strict"
            title={`Generated ${data.generatedAt} · Reset timezone ${effectiveTimezone}`}
          >
            <Clock className="size-3" strokeWidth={1.75} aria-hidden="true" />
            {effectiveTimezone} · {month ? `Billing ${month}` : `Cycle ${forecast.billingMonth}`} ·
            Updated {formatDateTime(data.generatedAt)}
          </span>
        </div>
      </div>

      {/* Inline Contextual Warnings (only rendered when actionable) */}
      {error ? (
        <ErrorBanner
          message={`Showing last loaded snapshot — refresh failed: ${error}`}
          onRetry={() => void loadDashboard(true)}
        />
      ) : null}

      {forecast.anomalyDetected ? (
        <div
          role="alert"
          data-testid="dashboard-anomaly-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-alert-border bg-status-alert-bg/60 px-4 py-2.5 text-xs text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>
              <strong>Spend spike detected:</strong> Today ({fmtMoney(forecast.todaySpendUsd)})
              is <strong className="font-mono-tabular">{forecast.anomalyRatio.toFixed(1)}×</strong>{' '}
              the 7-day rolling average ({fmtMoney(forecast.rolling7dAvgUsd)}/day).
            </span>
          </span>
          <div className="flex items-center gap-3">
            <span className="font-mono-tabular text-xs text-mid">{scope.scopeName}</span>
            {dashTab === 'overview' ? (
              <button
                type="button"
                onClick={() => setDashTab('efficiency')}
                className="font-semibold underline hover:opacity-80"
              >
                Inspect spike drivers →
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {degradedSources.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-alert-border bg-status-alert-bg/45 px-4 py-2 text-xs text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span>
              <strong>Telemetry notice:</strong>{' '}
              {degradedSources.map((s) => `${s.label}: ${s.note}`).join(' · ')}
            </span>
          </span>
          {isOrgAdmin || isBuAdmin ? (
            <button
              type="button"
              onClick={() => onNavigate('gateway', { gatewayTab: 'ops', settingsTab: 'telemetry' })}
              className="font-medium underline hover:opacity-80"
            >
              Inspect sources
            </button>
          ) : null}
        </div>
      ) : null}

      {/* FinOps Sub-Views */}
      {dashTab === 'efficiency' ? (
        loadingEfficiency && !efficiencyData ? (
          <LoadingLedger rows={5} />
        ) : efficiencyError && !efficiencyData ? (
          <ErrorBanner message={efficiencyError} onRetry={() => void loadEfficiency()} />
        ) : efficiencyData ? (
          <FinOpsEfficiencyTab
            data={efficiencyData}
            canEditPolicy={canEditPolicy}
            displayCurrency={activeCurrencyCode}
            exchangeRateToUsd={activeExchangeRate}
            onJumpToSimulator={() => setDashTab('simulator')}
            onOpenScopePolicy={openPolicyByScope}
            onNavigate={onNavigate}
          />
        ) : null
      ) : dashTab === 'tools' ? (
        loadingTools && !toolsData ? (
          <LoadingLedger rows={5} />
        ) : toolsError && !toolsData ? (
          <ErrorBanner message={toolsError} onRetry={() => void loadTools()} />
        ) : toolsData ? (
          <ToolsUsageTab
            data={toolsData}
            displayCurrency={activeCurrencyCode}
            exchangeRateToUsd={activeExchangeRate}
            categoryFilter={toolCategoryFilter}
            onCategoryFilterChange={(cat) => {
              setToolCategoryFilter(cat);
              setToolPage(1);
            }}
            sourceFilter={toolSourceFilter}
            onSourceFilterChange={(src) => {
              setToolSourceFilter(src);
              setToolPage(1);
            }}
            search={toolSearch}
            onSearchChange={(val) => {
              setToolSearch(val);
              setToolPage(1);
            }}
            sortBy={toolSortBy}
            onSortByChange={(val) => {
              setToolSortBy(val);
              setToolPage(1);
            }}
            page={toolPage}
            pageSize={toolPageSize}
            onPageChange={setToolPage}
            onPageSizeChange={setToolPageSize}
            onExportCsv={() => {
              const url = buildToolAnalyticsExportCsvUrl({
                scopeType: scopeId ? scopeType : undefined,
                scopeId: scopeId || undefined,
                range,
                month: month || undefined,
                toolCategory: toolCategoryFilter,
                telemetrySource: toolSourceFilter,
                search: toolSearch.trim() || undefined,
                sortBy: toolSortBy,
              });
              const a = document.createElement('a');
              a.href = url;
              a.download = `agy-tools-usage-${month || range}-${new Date().toISOString().slice(0, 10)}.csv`;
              document.body.appendChild(a);
              a.click();
              a.remove();
            }}
            onOpenToolAuditLogs={() =>
              onNavigate('access', { accessTab: 'audit', auditPlane: 'tools' })
            }
          />
        ) : null
      ) : dashTab === 'simulator' ? (
        loadingEfficiency && !efficiencyData ? (
          <LoadingLedger rows={4} />
        ) : efficiencyError && !efficiencyData ? (
          <ErrorBanner message={efficiencyError} onRetry={() => void loadEfficiency()} />
        ) : efficiencyData &&
          !efficiencyData.whatIfBaseline.models.some((m) => m.requestCount > 0) ? (
          <div className="preline-card" data-testid="simulator-empty">
            <PrelineEmptyState
              title={NO_DATA}
              description="The simulator works from past requests. It starts once people send some."
            />
          </div>
        ) : efficiencyData ? (
          <WhatIfSimulatorTab
            baseline={efficiencyData.whatIfBaseline}
            scopeName={scope.scopeName}
            scopeType={scope.scopeType}
            scopeId={scope.scopeId}
            tree={tree}
            canEditPolicy={canEditPolicy}
            displayCurrency={activeCurrencyCode}
            exchangeRateToUsd={activeExchangeRate}
            onApplyInBudgets={() => onNavigate('budgets', { budgetsTab: 'structure' })}
            onPolicyApplied={() => {
              void loadStructure();
              void loadDashboard(true);
              void loadEfficiency();
            }}
          />
        ) : null
      ) : dashTab === 'chargeback' ? (
        loadingChargeback && !chargebackData ? (
          <LoadingLedger rows={4} />
        ) : chargebackError && !chargebackData ? (
          <ErrorBanner message={chargebackError} onRetry={() => void loadChargeback()} />
        ) : chargebackData ? (
          <ChargebackFocusTab
            report={chargebackData}
            digest={digestPreview}
            range={range}
            month={month}
            source={source}
            provider={provider}
            displayCurrency={activeCurrencyCode}
            exchangeRateToUsd={activeExchangeRate}
            canSendDigest={isOrgAdmin || isBuAdmin}
            canEditPolicy={canEditPolicy}
            isOrgAdmin={isOrgAdmin}
            tree={tree}
            models={models}
            onOpenScopePolicy={openPolicyByScope}
            onOpenSettings={() => onNavigate('gateway', { gatewayTab: 'ops', settingsTab: 'telemetry' })}
            onChargebackRefresh={() => {
              void loadStructure();
              void loadChargeback();
              void loadDashboard(true);
            }}
          />
        ) : null
      ) : (
        <>
          {/* ROW 1: Preline Analytics Unified Hero Card (Attached 4-Up KPI Tab Strip + Dual-Series Chart) */}
          <section
            aria-label="Spend, savings, adoption and budget summary"
            data-testid="kpi-spend-pacing"
            className="preline-card overflow-hidden"
          >
            <AttachedKpiTabStrip
              items={kpiTabItems}
              activeId={activeKpiTab}
              onSelect={handleSelectKpiTab}
            />

            <PrelineHeroTelemetryChart
              metric={heroMetric}
              onSelectMetric={handleSelectHeroMetric}
              dailySeries={data.dailySeries}
              previousDailySeries={previousPeriod?.dailySeries}
              previousSpendUsd={previousPeriod?.spendUsd}
              previousRequests={previousPeriod?.requestCount}
              effectiveBudgetUsd={isScopeUncapped || isRollingWindow ? null : scope.effectiveLimitUsd}
              subtitle={
                isScopeUncapped
                  ? `${scope.scopeName} · MTD ${fmtMoney(forecast.mtdSpendUsd)} (Uncapped) · ${summary.requestCount.toLocaleString('en-US')} reqs · ${formatTokens(summary.totalTokens)} tok`
                  : `${scope.scopeName} · MTD ${fmtMoney(forecast.mtdSpendUsd)} / ${fmtMoney(scope.effectiveLimitUsd ?? 0, 0)} cap · ${summary.requestCount.toLocaleString('en-US')} reqs · ${formatTokens(summary.totalTokens)} tok`
              }
              isScopeUncapped={isScopeUncapped}
              isRollingWindow={isRollingWindow}
              kpiPrimarySpendUsd={kpiPrimarySpendUsd}
              guardrails={guardrails}
              nearCap={nearCap}
              seatComparison={seatComparison}
              canSetSeatPrice={isOrgAdmin && hasRequests}
              displayCurrency={activeCurrencyCode}
              exchangeRateToUsd={activeExchangeRate}
              onNavigateGuardrail={(target) => {
                if (target === 'approvals') {
                  onNavigate('budgets', { budgetsTab: 'approvals' });
                } else if (target === 'teams') {
                  onNavigate('budgets', { budgetsTab: 'structure' });
                } else if (target === 'people') {
                  // The directory reads its sort order from the address. Highest use first puts the
                  // people counted here at the top, including any who are already stopped.
                  const url = new URL(window.location.href);
                  url.searchParams.set('sort', 'utilization_desc');
                  window.history.replaceState(window.history.state, '', url);
                  onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'all' });
                } else {
                  onNavigate('budgets', { budgetsTab: 'people', statusFilter: target });
                }
              }}
              onOpenSeatPriceSettings={() => onNavigate('gateway', { gatewayTab: 'ops', settingsTab: 'telemetry' })}
            />

            {monthEndForecast ? (
              <div
                data-testid="dashboard-statistical-forecast-strip"
                className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/55 px-5 py-2.5 text-xs text-mid"
              >
                <p className="tabular-nums-strict">
                  <span className="font-semibold text-ink">
                    Month-end forecast{' '}
                    <span data-testid="dashboard-month-end-forecast">{monthEndForecast.amount}</span>
                  </span>
                  {monthEndForecast.likely ? ` · ${monthEndForecast.likely}` : null}
                  {!isScopeUncapped && scope.effectiveLimitUsd && forecast.projectedEomPct !== null ? (
                    <span className={forecast.projectedEomPct >= 100 ? 'text-status-alert' : undefined}>
                      {` · ${formatPercent(forecast.projectedEomPct, 0)} of the ${fmtMoney(scope.effectiveLimitUsd, 0)} cap`}
                    </span>
                  ) : null}
                </p>
                {typeof forecast.weekdayAvgUsd === 'number' &&
                typeof forecast.weekendAvgUsd === 'number' ? (
                  <span className="text-muted tabular-nums-strict">
                    Average {fmtMoney(forecast.weekdayAvgUsd)} on weekdays,{' '}
                    {fmtMoney(forecast.weekendAvgUsd)} on weekend days
                  </span>
                ) : null}
              </div>
            ) : null}

            {isRollingWindow ? (
              <div
                data-testid="dashboard-mtd-runway-strip"
                className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/70 px-5 py-2.5 text-xs text-mid"
              >
                <div className="flex flex-wrap items-center gap-2 tabular-nums-strict">
                  <span className="font-semibold text-ink">Monthly Burn-Up Runway</span>
                  <span>
                    MTD{' '}
                    <strong
                      data-testid="dashboard-total-usd"
                      title={formatUsdSubtitle(forecast.mtdSpendUsd) ?? undefined}
                      className="font-mono-tabular text-ink"
                    >
                      {fmtMoney(forecast.mtdSpendUsd)}
                    </strong>
                    {isScopeUncapped
                      ? ' (Uncapped)'
                      : scope.effectiveLimitUsd !== null
                        ? ` / ${fmtMoney(scope.effectiveLimitUsd, 0)} cap (${formatPercent(scope.utilizationPct ?? 0)})`
                        : ''}
                  </span>
                  <span className="text-muted">·</span>
                  <span
                    data-testid="kpi-rolling-window-secondary"
                    className="text-muted"
                    title={formatUsdSubtitle(summary.totalUsd) ?? undefined}
                  >
                    Day {forecast.daysElapsed}/{forecast.daysInMonth} ({forecast.billingMonth}) ·
                    Rolling {range.toUpperCase()} ({fmtMoney(summary.totalUsd)})
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setRange('mtd')}
                  className="font-medium text-plot hover:underline"
                >
                  Switch chart to MTD →
                </button>
              </div>
            ) : null}
          </section>

          {/* ROW 2: 2-Column Preline Bar-Overlay Leaderboards */}
          <section
            aria-label="Model mix and scope burn leaderboards"
            className="grid grid-cols-1 gap-4 lg:grid-cols-2"
          >
            {/* Left Card: Model & Token Mix (BarOverlayLeaderboard + 4-Segment TokenMixSegmentBar) */}
            <div className="preline-card flex flex-col overflow-hidden">
              <BarOverlayLeaderboard
                title="Model & token mix"
                subtitle={`${pluralize(data.byModel.length, 'active model')} · ${formatTokens(summary.totalTokens)} total tokens`}
                headerRight={
                  hasRequests ? (
                    <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                      {summary.frontierSharePct.toFixed(0)}% frontier
                    </span>
                  ) : null
                }
                columns={['Model', 'Spend', 'Share']}
                rows={modelLeaderboardRows}
                emptyText="No model usage recorded for this timeframe."
                className="flex-1 rounded-none border-0 shadow-none"
              />

              <div
                className="border-t border-line bg-paper/50 px-5 py-3.5"
                data-testid="dashboard-token-mix"
              >
                {hasRequests ? (
                  <TokenMixSegmentBar
                    inputCostUsd={summary.inputCostUsd}
                    outputCostUsd={summary.outputCostUsd}
                    thinkingCostUsd={summary.thinkingCostUsd}
                    cachedInputCostUsd={summary.cachedInputCostUsd}
                    totalUsd={summary.totalUsd}
                    displayCurrency={activeCurrencyCode}
                    exchangeRateToUsd={activeExchangeRate}
                  />
                ) : (
                  <p className="text-xs text-muted">
                    {NO_DATA}. {NO_DATA_HINT}
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => scrollToBreakdown('model')}
                className="w-full border-t border-line px-5 py-3 text-center text-xs font-medium text-plot transition-colors hover:bg-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40"
              >
                Full breakdown →
              </button>
            </div>

            {/* Right Card: Scope Burn & Quota Pacing (BarOverlayLeaderboard + SegmentedMicroMeter) */}
            <div className="preline-card flex flex-col overflow-hidden">
              <BarOverlayLeaderboard
                title={`${childHeaderLabel} burn & pacing`}
                subtitle={`Top ${childHeaderLabel.toLowerCase()} inside ${scope.scopeName}`}
                headerRight={
                  <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                    {pagination.total.toLocaleString('en-US')} total
                  </span>
                }
                columns={[
                  childHeaderLabel.replace(/s$/, ''),
                  'Spend',
                  data.childScopeType === 'surface' ? 'Share' : 'Cap',
                ]}
                rows={scopeLeaderboardRows}
                emptyText={`No ${childHeaderLabel.toLowerCase()} usage recorded for this window.`}
                className="flex-1 rounded-none border-0 shadow-none"
              />

              <div className="border-t border-line bg-paper/50 px-5 py-3.5">
                {cappedScopesForMeters.length > 0 ? (
                  <div className="space-y-2.5">
                    {cappedScopesForMeters.map((row) => {
                      const pct = row.utilizationPct ?? 0;
                      const tone =
                        pct >= 100 ? 'blocked' : pct >= 85 ? 'alert' : 'primary';
                      return (
                        <SegmentedMicroMeter
                          key={row.scopeId}
                          valuePct={pct}
                          segments={10}
                          tone={tone}
                          label={row.scopeName}
                          valueText={`${formatPercent(pct, 1)} of ${fmtMoney(row.effectiveLimitUsd ?? 0, 0)}`}
                        />
                      );
                    })}
                  </div>
                ) : hasInputTokens ? (
                  <SegmentedMicroMeter
                    valuePct={summary.cacheHitRatePct}
                    segments={10}
                    tone={summary.cacheHitRatePct >= cacheTargetPct ? 'healthy' : 'primary'}
                    label="Prompt cache hit efficiency"
                    valueText={`${formatPercent(summary.cacheHitRatePct, 1)} (target ${cacheTargetPct}%)`}
                  />
                ) : (
                  <p className="text-xs text-muted">
                    {NO_DATA}. {NO_DATA_HINT}
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => onNavigate('budgets', { budgetsTab: 'structure' })}
                className="w-full border-t border-line px-5 py-3 text-center text-xs font-medium text-plot transition-colors hover:bg-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40"
              >
                Manage budgets →
              </button>
            </div>
          </section>

          {/* ROW 3: 3-Column Analytical Bento (Cache Gauge, Adoption Funnel/Tiers, Governance Queue) */}
          <section
            aria-label="Cache efficiency, adoption concentration, and governance queue"
            className="grid grid-cols-1 gap-4 lg:grid-cols-3"
          >
            {/* Col 1: Preline CRM SemiCircleArcGauge — Cache & Efficiency */}
            <article className="preline-card flex flex-col justify-between overflow-hidden">
              <div className="p-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-ink">Cache &amp; efficiency</h2>
                  <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                    {cacheTargetPct}% target
                  </span>
                </div>

                <div className="mt-3" data-testid="dashboard-cache-gauge">
                  <SemiCircleArcGauge
                    valuePct={hasInputTokens ? summary.cacheHitRatePct : 0}
                    headline={hasInputTokens ? formatPercent(summary.cacheHitRatePct, 1) : NO_DATA}
                    delta={
                      hasInputTokens
                        ? `${cacheTargetGap >= 0 ? '+' : ''}${cacheTargetGap.toFixed(1)} pts vs target`
                        : undefined
                    }
                    deltaPositive={cacheTargetGap >= 0}
                    subtitle={
                      hasInputTokens
                        ? `${formatTokens(summary.cachedInputTokens)} cached of ${formatTokens(totalInputTokens)} input tokens`
                        : NO_DATA_HINT
                    }
                    segments={hasInputTokens ? cacheGaugeSegments : undefined}
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={() => setDashTab('efficiency')}
                className="w-full border-t border-line px-5 py-3 text-center text-xs font-medium text-plot transition-colors hover:bg-paper focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40"
              >
                Inspect efficiency &amp; waste →
              </button>
            </article>

            {/* Col 2: Adoption Funnel / Spend Tiers (or Client Surfaces on user scope) */}
            <div className="flex flex-col">
              {isUserScope ? (
                <div className="preline-card flex h-full flex-col overflow-hidden">
                  <BarOverlayLeaderboard
                    title="Client surfaces"
                    subtitle={`IDE & CLI breakdown for ${scope.scopeName}`}
                    columns={['Surface', 'Spend', 'Share']}
                    rows={surfaceLeaderboardRows}
                    emptyText="No surface activity recorded."
                    className="flex-1 rounded-none border-0 shadow-none"
                  />
                  <div className="border-t border-line px-5 py-3 text-xs text-muted tabular-nums-strict">
                    {formatTokens(summary.avgTokensPerRequest)} avg tokens / request
                  </div>
                </div>
              ) : !hasRequests || !adoption ? (
                <article
                  className="preline-card flex h-full flex-col p-5"
                  data-testid="dashboard-adoption-empty"
                >
                  <h2 className="text-sm font-semibold text-ink">Adoption</h2>
                  <PrelineEmptyState title={NO_DATA} description={NO_DATA_HINT} className="flex-1" />
                </article>
              ) : (
                <div className="relative h-full">
                  <div
                    role="group"
                    aria-label="Adoption view mode"
                    className="absolute top-5 right-5 z-10 inline-flex rounded-lg border border-line bg-well p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => setAdoptionTab('funnel')}
                      className={cn(
                        'rounded-md px-2 py-0.5 font-medium transition-colors',
                        adoptionTab === 'funnel'
                          ? 'bg-card text-ink shadow-2xs'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      Funnel
                    </button>
                    <button
                      type="button"
                      onClick={() => setAdoptionTab('distribution')}
                      className={cn(
                        'rounded-md px-2 py-0.5 font-medium transition-colors',
                        adoptionTab === 'distribution'
                          ? 'bg-card text-ink shadow-2xs'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      Tiers
                    </button>
                  </div>
                  {adoptionTab === 'funnel' ? (
                    <AdoptionFunnelTile
                      stages={adoption.funnel}
                      previousActiveUsers={previousPeriod?.activeUsers}
                    />
                  ) : (
                    <SpendDistributionTile
                      buckets={adoption.spendDistribution}
                      medianSpendUsd={adoption.medianSpendPerActiveUserUsd}
                      activeUsersCount={adoption.activeUsersCount}
                    />
                  )}
                </div>
              )}
            </div>

            {/* Col 3: Actionable Governance Queue (Approvals + Alerts + Cloud Billing Health) */}
            <article
              className="preline-card flex flex-col justify-between overflow-hidden"
              data-testid="dashboard-governance-card"
            >
              <div className="flex flex-1 flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-line px-5 pt-3">
                  <div
                    role="tablist"
                    aria-label="Governance queue"
                    className="-mb-px flex items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={governanceTab === 'approvals'}
                      onClick={() => setGovernanceTab('approvals')}
                      className={cn(
                        'shrink-0 whitespace-nowrap border-b-2 px-2 py-2 text-xs transition-colors',
                        governanceTab === 'approvals'
                          ? 'border-plot font-semibold text-plot'
                          : 'border-transparent font-medium text-mid hover:text-ink',
                      )}
                    >
                      Approvals ({pendingTopups.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={governanceTab === 'alerts'}
                      onClick={() => setGovernanceTab('alerts')}
                      className={cn(
                        'shrink-0 whitespace-nowrap border-b-2 px-2 py-2 text-xs transition-colors',
                        governanceTab === 'alerts'
                          ? 'border-plot font-semibold text-plot'
                          : 'border-transparent font-medium text-mid hover:text-ink',
                      )}
                    >
                      Alerts ({unackedAlertsCount})
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      governanceTab === 'approvals'
                        ? onNavigate('budgets', { budgetsTab: 'approvals' })
                        : onNavigate('access', { accessTab: 'audit', auditPlane: 'alerts' })
                    }
                    className="mb-1 shrink-0 text-xs font-medium text-plot hover:underline"
                  >
                    View all
                  </button>
                </div>

                <div className="flex-1 px-5 py-4">
                  {governanceTab === 'approvals' ? (
                    pendingTopups.length === 0 ? (
                      <PrelineEmptyState
                        icon={<Check className="size-4 text-positive" aria-hidden="true" />}
                        title="Queue clear"
                        description="No pending budget top-up requests in this scope."
                        className="py-6"
                      />
                    ) : (
                      <div className="divide-y divide-line">
                        {pendingTopups.slice(0, 3).map((req) => (
                          <div key={req.requestId} className="py-2.5 first:pt-0 last:pb-0">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="truncate text-[13px] font-semibold text-ink">
                                  {req.scopeName}
                                </p>
                                <p className="truncate text-[11.5px] text-muted">
                                  {req.requesterName} · {formatScopeLabel(req.scopeType)}
                                </p>
                              </div>
                              <span
                                title={formatUsdSubtitle(req.requestedUsd, 0) ?? undefined}
                                className="shrink-0 font-mono-tabular text-xs font-semibold text-plot"
                              >
                                +{fmtMoney(req.requestedUsd, 0)} · {req.durationDays}d
                              </span>
                            </div>
                            {req.canDecide ? (
                              <div className="mt-2 flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={decidingId === req.requestId}
                                  onClick={() => void handleQuickDecision(req.requestId, 'approved')}
                                  className="ledger-btn-primary flex-1 py-1 text-[11.5px]"
                                >
                                  <Check className="size-3.5" strokeWidth={2} aria-hidden="true" />
                                  Approve
                                </button>
                                <button
                                  type="button"
                                  disabled={decidingId === req.requestId}
                                  onClick={() => void handleQuickDecision(req.requestId, 'rejected')}
                                  className="ledger-btn-secondary py-1 text-[11.5px]"
                                >
                                  <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
                                  Reject
                                </button>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )
                  ) : recentAlerts.length === 0 ? (
                    <PrelineEmptyState
                      icon={<Layers className="size-4 text-muted" aria-hidden="true" />}
                      title="No recent alerts"
                      description="Budget alerts for this scope will appear here."
                      className="py-6"
                    />
                  ) : (
                    <ul className="divide-y divide-line">
                      {recentAlerts.slice(0, 4).map((alert) => (
                        <li key={alert.alertId} className="py-2 text-xs first:pt-0 last:pb-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-ink">{alert.scopeName}</span>
                            <BudgetDecisionTag
                              decision={
                                alert.actionTaken === 'BLOCK'
                                  ? 'BLOCK'
                                  : alert.actionTaken === 'DOWNGRADE'
                                    ? 'DOWNGRADE'
                                    : 'ALLOW'
                              }
                            />
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] text-muted">
                            <span className="font-mono-tabular">
                              ≥{alert.thresholdPct}% · {formatDateTime(alert.eventTs)}
                            </span>
                            {!alert.acknowledged ? (
                              <button
                                type="button"
                                disabled={ackingAlertId === alert.alertId}
                                onClick={() => void handleQuickAckAlert(alert.alertId)}
                                className="font-medium text-plot hover:underline"
                              >
                                Ack
                              </button>
                            ) : (
                              <span>Acked</span>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              {/* Compact Cloud Billing Reconciliation Footer */}
              {reconciliation ? (
                <div className="flex items-center justify-between gap-2 border-t border-line bg-paper/50 px-5 py-3 text-xs">
                  <span className="text-mid">Cloud Billing</span>
                  {reconciliation.status === 'NOT_CONFIGURED' ? (
                    <button
                      type="button"
                      onClick={() => onNavigate('gateway', { gatewayTab: 'ops', settingsTab: 'telemetry' })}
                      className="font-medium text-plot hover:underline"
                    >
                      Link export →
                    </button>
                  ) : (
                    <div className="flex items-center gap-2">
                      {reconciliation.driftPctSigned !== null ? (
                        <span className="font-mono-tabular text-[11.5px] text-mid">
                          {reconciliation.driftPctSigned >= 0 ? '+' : ''}
                          {reconciliation.driftPctSigned.toFixed(2)}%
                        </span>
                      ) : null}
                      <ReconciliationStatusTag status={reconciliation.status} />
                    </div>
                  )}
                </div>
              ) : null}
            </article>
          </section>

          {/* ROW 3B: Calm Repo & Project Attribution / AI CoE Outcomes Card */}
          {data.aiCoeOutcomes || data.attribution ? (
            <section
              aria-label="Repo and project attribution and AI CoE outcomes"
              data-testid="dashboard-attribution-outcomes-card"
              className="preline-card grid grid-cols-1 divide-y divide-line overflow-hidden lg:grid-cols-12 lg:divide-x lg:divide-y-0"
            >
              {/* Left: AI CoE Outcomes */}
              <div className="flex flex-col justify-between p-5 lg:col-span-5">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-ink">AI CoE outcomes</h2>
                    {data.aiCoeOutcomes && hasOutcomes ? (
                      <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                        {formatPercent(data.aiCoeOutcomes.successRatePct, 1)} success
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 text-xs text-muted">
                    Unit cost per completed turn and spend lost to errors or policy blocks.
                  </p>

                  {data.aiCoeOutcomes && !hasOutcomes ? (
                    <p data-testid="outcomes-no-data" className="mt-4 text-xs text-muted">
                      {NO_DATA}. {NO_DATA_HINT}
                    </p>
                  ) : data.aiCoeOutcomes ? (
                    <div className="mt-4 grid grid-cols-2 gap-3">
                      <div className="rounded-xl border border-line bg-paper/70 p-3.5">
                        <span className="text-[11px] font-medium text-muted">
                          Cost / completed req
                        </span>
                        <p
                          data-testid="outcomes-cost-per-completed"
                          title={
                            formatUsdSubtitle(data.aiCoeOutcomes.costPerCompletedRequestUsd, 4) ??
                            undefined
                          }
                          className="mt-1 font-mono-tabular text-lg font-semibold text-ink"
                        >
                          {fmtMoney(
                            data.aiCoeOutcomes.costPerCompletedRequestUsd,
                            activeCurrencyCode === 'USD' ? 4 : undefined,
                          )}
                        </p>
                        <span className="font-mono-tabular text-[11px] text-muted">
                          {data.aiCoeOutcomes.completedRequests.toLocaleString('en-US')} completed
                        </span>
                      </div>

                      <div className="rounded-xl border border-line bg-paper/70 p-3.5">
                        <span className="text-[11px] font-medium text-muted">
                          Error-loop waste
                        </span>
                        <p
                          data-testid="outcomes-error-loop-waste"
                          title={
                            formatUsdSubtitle(data.aiCoeOutcomes.errorLoopWasteUsd, 2) ?? undefined
                          }
                          className={cn(
                            'mt-1 font-mono-tabular text-lg font-semibold',
                            data.aiCoeOutcomes.errorLoopWasteUsd > 0
                              ? 'text-status-alert'
                              : 'text-positive',
                          )}
                        >
                          {fmtMoney(data.aiCoeOutcomes.errorLoopWasteUsd)}
                        </p>
                        <span className="font-mono-tabular text-[11px] text-muted">
                          {data.aiCoeOutcomes.erroredRequests.toLocaleString('en-US')} error/blocked
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>

                {data.attribution?.byWorkflow && data.attribution.byWorkflow.length > 0 ? (
                  <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-line pt-3">
                    <span className="text-[11px] font-medium text-muted">Workflows:</span>
                    {data.attribution.byWorkflow.slice(0, 4).map((wf) => (
                      <span
                        key={wf.key}
                        className="rounded-full border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-mid"
                      >
                        {wf.label} · {wf.sharePct.toFixed(0)}%
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              {/* Right: Top Repositories / Projects Attribution */}
              <div className="flex flex-col p-5 lg:col-span-7">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <GitBranch className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    <h2 className="text-sm font-semibold text-ink">
                      Repo &amp; project attribution
                    </h2>
                  </div>

                  <div
                    role="tablist"
                    aria-label="Attribution dimension"
                    className="inline-flex rounded-lg border border-line bg-well p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={attributionTab === 'repo'}
                      onClick={() => setAttributionTab('repo')}
                      className={cn(
                        'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                        attributionTab === 'repo'
                          ? 'bg-card text-ink shadow-2xs'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      Repositories
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={attributionTab === 'project'}
                      onClick={() => setAttributionTab('project')}
                      className={cn(
                        'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                        attributionTab === 'project'
                          ? 'bg-card text-ink shadow-2xs'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      Projects
                    </button>
                  </div>
                </div>

                {(() => {
                  const rows =
                    attributionTab === 'repo'
                      ? (data.attribution?.byRepo ?? [])
                      : (data.attribution?.byProject ?? []);
                  const maxUsd = Math.max(0.000001, ...rows.map((r) => r.totalUsd));
                  if (rows.length === 0) {
                    return (
                      <p className="mt-6 text-xs text-muted">
                        Send <code className="font-mono-tabular">X-AGY-Repo</code> or{' '}
                        <code className="font-mono-tabular">X-AGY-Project</code> headers from IDE or
                        CI agents to attribute spend by codebase.
                      </p>
                    );
                  }
                  return (
                    <div className="mt-3.5 space-y-2">
                      {rows.slice(0, 5).map((r) => {
                        const widthPct = Math.max(4, Math.min(100, (r.totalUsd / maxUsd) * 100));
                        return (
                          <div
                            key={r.key}
                            className="relative overflow-hidden rounded-lg border border-line bg-card px-3 py-2 text-xs"
                          >
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-y-0 left-0 bg-blue-1/75 dark:bg-blue-1/40"
                              style={{ width: `${widthPct}%` }}
                            />
                            <div className="relative flex items-center justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <span
                                  className="block truncate font-mono-tabular font-medium text-ink"
                                  title={r.label}
                                >
                                  {r.label}
                                </span>
                                <span className="text-[11px] text-muted">
                                  {r.requestCount.toLocaleString('en-US')} reqs ·{' '}
                                  {pluralize(r.activeUsersCount, 'dev')}
                                </span>
                              </div>
                              <div className="shrink-0 text-right font-mono-tabular">
                                <span className="block font-semibold text-ink">
                                  {fmtMoney(r.totalUsd)}
                                </span>
                                <span className="text-[11px] text-muted">
                                  {r.sharePct.toFixed(0)}%
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            </section>
          ) : null}

          {/* ROW 4: Unified Drill-Down Breakdown (Org -> BU -> Team -> User | Models | Daily Ledger) */}
          <section
            ref={breakdownSectionRef}
            className="preline-card overflow-hidden"
            data-testid="dashboard-breakdown-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 pt-3 pb-0">
              <div
                role="tablist"
                aria-label="Breakdown view"
                className="-mb-px flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'scope'}
                  onClick={() => setBreakdownTab('scope')}
                  className={cn(
                    'shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] transition-colors',
                    breakdownTab === 'scope'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent font-medium text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  {childHeaderLabel} ({pagination.total.toLocaleString('en-US')})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'model'}
                  onClick={() => setBreakdownTab('model')}
                  className={cn(
                    'shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] transition-colors',
                    breakdownTab === 'model'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent font-medium text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  Models ({data.byModel.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'daily'}
                  onClick={() => setBreakdownTab('daily')}
                  className={cn(
                    'shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] transition-colors',
                    breakdownTab === 'daily'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent font-medium text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  Daily ledger ({data.dailySeries.length})
                </button>
              </div>

              {breakdownTab === 'scope' ? (
                <div className="mb-2.5 flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      aria-label={`Filter ${childHeaderLabel.toLowerCase()}`}
                      value={childSearch}
                      onChange={(e) => setChildSearch(e.target.value)}
                      placeholder={`Search ${childHeaderLabel.toLowerCase()}…`}
                      className="preline-search-soft h-8 min-h-0 w-52 py-1 pr-3 pl-8 text-xs"
                    />
                  </div>

                  <select
                    aria-label="Sort breakdown"
                    value={childSort}
                    onChange={(e) => {
                      setChildSort(e.target.value as ChildSort);
                      setChildPage(1);
                    }}
                    className="h-8 rounded-lg border border-line bg-card px-2.5 text-xs text-ink focus:border-plot focus:outline-none"
                  >
                    <option value="spend_desc">Highest spend</option>
                    <option value="tokens_desc">Most tokens</option>
                    <option value="requests_desc">Most requests</option>
                    <option value="name_asc">Name A–Z</option>
                  </select>
                </div>
              ) : null}
            </div>

            {breakdownTab === 'scope' ? (
              data.byChildScope.length === 0 ? (
                <PrelineEmptyState
                  title="No matching records"
                  description="Adjust the scope, search filter, or timeframe to inspect child spend."
                />
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px] xl:min-w-0">
                      <thead>
                        <tr>
                          <th className="ledger-th">{childHeaderLabel}</th>
                          {showAdoptionColumns ? (
                            <th className="ledger-th text-right">Adoption</th>
                          ) : (
                            <th className="ledger-th text-right">Requests</th>
                          )}
                          <th className="ledger-th text-right">Spend</th>
                          <th className="ledger-th w-40">Budget &amp; pacing</th>
                          <th className="ledger-th text-right">Cache &amp; savings</th>
                          {showAdoptionColumns && seatComparison ? (
                            <th
                              title="What seats for the active people would have cost, minus the actual spend. A plus means seats cost more."
                              className="ledger-th text-right"
                            >
                              Compared with seats
                            </th>
                          ) : (
                            <th className="ledger-th text-right">Tokens</th>
                          )}
                          {canEditPolicy && data.childScopeType !== 'surface' ? (
                            <th className="ledger-th text-right">Actions</th>
                          ) : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {data.byChildScope.map((row) => {
                          const clickable = row.scopeType !== 'surface';
                          const rowOptSaved = row.cacheSavingsUsd + row.downgradeSavingsUsd;
                          return (
                            <tr
                              key={row.scopeId}
                              data-testid={`dashboard-child-row-${row.scopeId}`}
                              onClick={() => clickable && handleDrillRow(row)}
                              className={cn(
                                'transition-colors hover:bg-surface-hover',
                                clickable && 'cursor-pointer',
                              )}
                            >
                              <td className="px-3.5 py-3">
                                <div className="flex items-center gap-2.5">
                                  {row.scopeType === 'user' ? (
                                    <span
                                      aria-hidden="true"
                                      className="grid size-7 shrink-0 place-items-center rounded-full border border-accent-border bg-blue-1 text-[11px] font-semibold text-plot"
                                    >
                                      {getInitials(row.scopeName)}
                                    </span>
                                  ) : null}
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="max-w-[200px] truncate font-medium text-ink">
                                        {row.scopeName}
                                      </span>
                                      {clickable ? (
                                        <ChevronRight
                                          className="size-3.5 shrink-0 text-muted"
                                          strokeWidth={1.75}
                                          aria-hidden="true"
                                        />
                                      ) : null}
                                    </div>
                                    {row.subtitle || row.costCenter ? (
                                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                        {row.subtitle ? (
                                          <span className="max-w-[180px] truncate font-mono-tabular text-[11px] text-muted">
                                            {row.subtitle}
                                          </span>
                                        ) : null}
                                        {row.costCenter ? (
                                          <span className="rounded-full border border-line bg-well px-1.5 py-0.25 font-mono-tabular text-[10px] font-medium text-mid">
                                            {row.costCenter}
                                          </span>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                </div>
                              </td>

                              {showAdoptionColumns ? (
                                <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                                  <div className="font-medium text-ink">
                                    {hasRequests && (row.provisionedUsersCount ?? 0) > 0
                                      ? formatPercent(row.adoptionRatePct ?? 0)
                                      : '—'}
                                  </div>
                                  <div className="text-[11px] text-muted">
                                    {row.activeUsersCount ?? 0} / {row.provisionedUsersCount ?? 0} active
                                  </div>
                                </td>
                              ) : (
                                <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                                  <div>{row.requestCount.toLocaleString('en-US')}</div>
                                  {row.requestCount > 0 ? (
                                    <div className="text-[11px] text-muted">
                                      {fmtMoney(
                                        row.avgCostPerRequestUsd,
                                        activeCurrencyCode === 'USD' ? 4 : undefined,
                                      )}
                                      /req
                                    </div>
                                  ) : null}
                                </td>
                              )}

                              <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                                <div
                                  title={formatUsdSubtitle(row.totalUsd) ?? undefined}
                                  className="font-semibold text-ink"
                                >
                                  {fmtMoney(
                                    row.totalUsd,
                                    activeCurrencyCode === 'USD'
                                      ? row.totalUsd < 10
                                        ? 3
                                        : 2
                                      : undefined,
                                  )}
                                </div>
                                {showAdoptionColumns &&
                                row.avgSpendPerActiveUserUsd !== undefined ? (
                                  <div className="text-[11px] text-muted">
                                    {fmtMoney(row.avgSpendPerActiveUserUsd)} / active
                                  </div>
                                ) : (
                                  <div className="text-[11px] text-muted">
                                    {formatTokens(row.totalTokens)} tok
                                  </div>
                                )}
                              </td>

                              <td className="px-3.5 py-3">
                                {row.monthlyUncapped ? (
                                  <div className="space-y-1">
                                    <div className="flex justify-between font-mono-tabular text-[11px]">
                                      <span className="font-medium text-mid">Uncapped</span>
                                      <span className="text-muted">No cap</span>
                                    </div>
                                    <div
                                      aria-label="Uncapped monthly budget"
                                      className="h-2 w-full rounded-full bg-well"
                                    />
                                  </div>
                                ) : row.effectiveLimitUsd !== null &&
                                  row.utilizationPct !== null ? (
                                  <div className="space-y-1">
                                    <div className="flex justify-between font-mono-tabular text-[11px]">
                                      <span
                                        title={
                                          formatUsdSubtitle(row.effectiveLimitUsd, 0) ?? undefined
                                        }
                                        className="text-muted"
                                      >
                                        Cap {fmtMoney(row.effectiveLimitUsd, 0)}
                                      </span>
                                      <span className="font-medium text-ink">
                                        {formatPercent(row.utilizationPct)}
                                      </span>
                                    </div>
                                    <BudgetBar utilizationPct={row.utilizationPct} compact />
                                  </div>
                                ) : (
                                  <span className="text-muted">—</span>
                                )}
                              </td>

                              <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                                {row.requestCount > 0 ? (
                                  <>
                                    <div
                                      title={formatUsdSubtitle(rowOptSaved) ?? undefined}
                                      className="text-positive"
                                    >
                                      +
                                      {fmtMoney(
                                        rowOptSaved,
                                        activeCurrencyCode === 'USD'
                                          ? rowOptSaved < 1
                                            ? 3
                                            : 2
                                          : undefined,
                                      )}
                                    </div>
                                    <div className="text-[11px] text-muted">
                                      {row.cacheHitRatePct.toFixed(0)}% cache
                                    </div>
                                  </>
                                ) : (
                                  <span className="text-muted">—</span>
                                )}
                              </td>

                              {showAdoptionColumns && seatComparison ? (
                                <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                                  {row.paygVsSeatsSavingsUsd !== null &&
                                  row.paygVsSeatsSavingsUsd !== undefined ? (
                                    <span
                                      title={
                                        formatUsdSubtitle(row.paygVsSeatsSavingsUsd, 0) ?? undefined
                                      }
                                      className={cn(
                                        'font-semibold',
                                        row.paygVsSeatsSavingsUsd >= 0
                                          ? 'text-positive'
                                          : 'text-status-alert',
                                      )}
                                    >
                                      {row.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                                      {fmtMoney(Math.abs(row.paygVsSeatsSavingsUsd), 0)}
                                    </span>
                                  ) : (
                                    <span className="text-muted">—</span>
                                  )}
                                </td>
                              ) : (
                                <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                                  <div>{formatTokens(row.totalTokens)}</div>
                                  <div className="text-[11px] text-muted">
                                    {formatTokens(row.outputTokens + row.thinkingTokens)} out
                                  </div>
                                </td>
                              )}

                              {canEditPolicy && data.childScopeType !== 'surface' ? (
                                <td
                                  className="whitespace-nowrap px-3.5 py-3 text-right"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    onClick={() => handleOpenRowPolicy(row)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11.5px] font-medium text-mid transition-colors hover:border-line-strong hover:bg-well hover:text-ink"
                                  >
                                    <SlidersHorizontal
                                      className="size-3"
                                      strokeWidth={1.75}
                                      aria-hidden="true"
                                    />
                                    Cap
                                  </button>
                                </td>
                              ) : null}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {pagination.total > pagination.pageSize || pagination.page > 1 ? (
                    <PrelineTablePagination
                      page={pagination.page}
                      pageSize={pagination.pageSize}
                      total={pagination.total}
                      totalPages={pagination.totalPages}
                      itemLabel={childHeaderLabel.toLowerCase()}
                      pageSizeOptions={[25, 50, 100]}
                      onPageChange={setChildPage}
                      onPageSizeChange={(sz) => {
                        setChildPageSize(sz);
                        setChildPage(1);
                      }}
                    />
                  ) : null}
                </>
              )
            ) : breakdownTab === 'model' ? (
              <div className="p-4">
                <ExpandableModelAttributionList models={data.byModel} />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] border-collapse text-left text-[12.5px] xl:min-w-0">
                  <thead>
                    <tr>
                      <th className="ledger-th">Date</th>
                      <th className="ledger-th">Top model</th>
                      <th className="ledger-th text-right">Requests</th>
                      <th className="ledger-th text-right">Tokens</th>
                      <th className="ledger-th text-right">Cache hit</th>
                      <th className="ledger-th text-right">Spend</th>
                      <th className="ledger-th text-right">Day Δ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {(data.dailyLedger ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-4 py-8 text-center text-muted">
                          No daily telemetry in selected range
                        </td>
                      </tr>
                    ) : (
                      [...(data.dailyLedger ?? [])].reverse().map((row) => (
                        <tr key={row.date} className="transition-colors hover:bg-surface-hover">
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono-tabular font-medium text-ink">
                            {formatShortDate(row.date)}
                          </td>
                          <td className="max-w-[240px] truncate px-4 py-2.5 text-mid">
                            {row.topModelName ?? '—'}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-mid">
                            {row.requests.toLocaleString('en-US')}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-ink">
                            {formatTokens(row.tokens)}
                          </td>
                          <td
                            className={cn(
                              'whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular',
                              row.requests > 0 ? 'text-positive' : 'text-muted',
                            )}
                          >
                            {row.requests > 0 ? `${row.cacheHitRatePct.toFixed(0)}%` : '—'}
                          </td>
                          <td
                            title={formatUsdSubtitle(row.costUsd, 3) ?? undefined}
                            className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular font-semibold text-ink"
                          >
                            {fmtMoney(row.costUsd, activeCurrencyCode === 'USD' ? 3 : undefined)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-[11.5px]">
                            {row.deltaPct === null ? (
                              <span className="text-muted">—</span>
                            ) : (
                              <span className={row.deltaPct > 0 ? 'text-mid' : 'text-positive'}>
                                {row.deltaPct > 0 ? '+' : ''}
                                {row.deltaPct.toFixed(0)}%
                              </span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ROW 5: Preline Admin/Analytics Server-Paginated Top Spenders Leaderboard */}
          <section
            className="preline-card overflow-hidden"
            data-testid="dashboard-top-spenders-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-ink">Top Spenders</h2>
                  {topSpenders ? (
                    <span className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                      {topSpenders.summary.activeUsersCount.toLocaleString('en-US')} active ·{' '}
                      {topSpenders.total.toLocaleString('en-US')} total
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  Server-paginated engineer leaderboard across {scope.scopeName} (
                  {month || range.toUpperCase()}). Click any engineer to drill into personal usage.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    id="top-spenders-search"
                    data-testid="top-spenders-search"
                    aria-label="Search top spenders by engineer, team, or cost center"
                    value={topSpendersSearch}
                    onChange={(e) => setTopSpendersSearch(e.target.value)}
                    placeholder="Search engineer, team, cost center…"
                    className="preline-search-soft h-8 min-h-0 w-56 py-1 pr-3 pl-8 text-xs"
                  />
                </div>

                <select
                  aria-label="Sort top spenders"
                  id="top-spenders-sort"
                  value={topSpendersSort}
                  onChange={(e) => {
                    setTopSpendersSort(e.target.value as TopSpendersSort);
                    setTopSpendersPage(1);
                  }}
                  className="h-8 rounded-lg border border-line bg-card px-2.5 text-xs text-ink focus:border-plot focus:outline-none"
                >
                  <option value="spend_desc">Highest spend</option>
                  <option value="utilization_desc">Highest utilization</option>
                  <option value="tokens_desc">Most tokens</option>
                  <option value="requests_desc">Most requests</option>
                  <option value="name_asc">Name A–Z</option>
                </select>

                <button
                  type="button"
                  id="btn-export-top-spenders-csv"
                  data-testid="btn-export-top-spenders-csv"
                  disabled={exportingTopSpendersCsv}
                  onClick={() => void handleExportTopSpendersCsv()}
                  className="ledger-btn-secondary h-8 text-xs"
                >
                  <DownloadIcon size={13} />
                  {exportingTopSpendersCsv ? 'Exporting…' : 'Export CSV'}
                </button>
              </div>
            </div>

            {topSpendersError ? (
              <div className="p-4">
                <ErrorBanner
                  message={topSpendersError}
                  onRetry={() => void loadTopSpenders()}
                />
              </div>
            ) : loadingTopSpenders && !topSpenders ? (
              <div className="p-4">
                <LoadingLedger rows={4} />
              </div>
            ) : !topSpenders || topSpenders.items.length === 0 ? (
              <PrelineEmptyState
                title="No matching engineers"
                description="Adjust the search query, scope, or timeframe to view top spenders."
              />
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] border-collapse text-left text-[12.5px] xl:min-w-0">
                    <thead>
                      <tr>
                        <th className="ledger-th w-10 text-right">#</th>
                        <th className="ledger-th">Engineer</th>
                        <th className="ledger-th">BU &amp; Team</th>
                        <th className="ledger-th text-right">
                          {isRollingWindow ? `${range.toUpperCase()} Spend` : 'Spend'}
                        </th>
                        <th className="ledger-th w-40">Monthly Utilization</th>
                        <th className="ledger-th">Top Model &amp; Cache</th>
                        <th className="ledger-th text-right">Tokens / Reqs</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {topSpenders.items.map((row) => (
                        <tr
                          key={row.userId}
                          data-testid={`top-spender-row-${row.userId}`}
                          onClick={() => applyScope('user', row.userId, row.displayName)}
                          className="cursor-pointer transition-colors hover:bg-surface-hover"
                        >
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-xs text-muted">
                            {row.rank}
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="flex items-center gap-2.5">
                              <span
                                aria-hidden="true"
                                className="grid size-7 shrink-0 place-items-center rounded-full border border-line bg-well text-[11px] font-semibold text-ink"
                              >
                                {getInitials(row.displayName)}
                              </span>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1">
                                  <span className="max-w-[175px] truncate font-medium text-ink">
                                    {row.displayName}
                                  </span>
                                  <ChevronRight
                                    className="size-3.5 shrink-0 text-muted"
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                  />
                                </div>
                                <p
                                  className="max-w-[195px] truncate font-mono-tabular text-[11px] text-muted"
                                  title={row.email}
                                >
                                  {row.email}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="max-w-[130px] truncate rounded-full border border-line bg-paper px-2 py-0.5 text-[11px] font-medium text-ink"
                                title={row.teamName}
                              >
                                {row.teamName}
                              </span>
                              <span
                                className="max-w-[120px] truncate rounded-full border border-line bg-well px-2 py-0.5 text-[11px] text-mid"
                                title={row.buName}
                              >
                                {row.buName}
                              </span>
                              {row.costCenter ? (
                                <span className="rounded-full border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10px] text-muted">
                                  {row.costCenter}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                            <div
                              title={formatUsdSubtitle(row.spendUsd) ?? undefined}
                              className="font-semibold text-ink"
                            >
                              {fmtMoney(row.spendUsd)}
                            </div>
                            {isRollingWindow ? (
                              <div className="text-[11px] text-muted">
                                MTD {fmtMoney(row.mtdSpendUsd)}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-3.5 py-3">
                            {row.monthlyUncapped ? (
                              <div className="space-y-1">
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span className="font-medium text-mid">Uncapped</span>
                                  <span className="text-muted">No cap</span>
                                </div>
                                <div
                                  aria-label="Uncapped monthly budget"
                                  className="h-2 w-full rounded-full bg-well"
                                />
                              </div>
                            ) : (
                              <div className="space-y-1">
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span
                                    title={formatUsdSubtitle(row.effectiveLimitUsd, 0) ?? undefined}
                                    className="text-muted"
                                  >
                                    Cap {fmtMoney(row.effectiveLimitUsd, 0)}
                                  </span>
                                  <span className="font-medium text-ink">
                                    {formatPercent(row.utilizationPct)}
                                  </span>
                                </div>
                                <BudgetBar
                                  utilizationPct={row.utilizationPct}
                                  status={row.status}
                                  compact
                                />
                              </div>
                            )}
                          </td>
                          <td className="px-3.5 py-3">
                            <div
                              className="max-w-[165px] truncate font-mono-tabular text-xs text-ink"
                              title={row.topModelName ?? undefined}
                            >
                              {row.topModelName ?? '—'}
                            </div>
                            {row.requestCount > 0 ? (
                              <div className="font-mono-tabular text-[11px] text-positive">
                                {row.cacheHitRatePct.toFixed(0)}% cache
                              </div>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                            <div className="text-ink">{formatTokens(row.totalTokens)}</div>
                            <div className="text-[11px] text-muted">
                              {row.requestCount.toLocaleString('en-US')} reqs
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {topSpenders.total > topSpenders.pageSize || topSpenders.page > 1 ? (
                  <PrelineTablePagination
                    page={topSpenders.page}
                    pageSize={topSpenders.pageSize}
                    total={topSpenders.total}
                    totalPages={topSpenders.totalPages}
                    itemLabel="engineers"
                    pageSizeOptions={[10, 25, 50, 100]}
                    onPageChange={setTopSpendersPage}
                    onPageSizeChange={(sz) => {
                      setTopSpendersPageSize(sz);
                      setTopSpendersPage(1);
                    }}
                  />
                ) : null}
              </>
            )}
          </section>

          {/* ROW 6: Collapsible Deep Telemetry & AI CoE Patterns */}
          <section className="preline-card overflow-hidden" data-testid="dashboard-deep-telemetry">
            <button
              type="button"
              id="dashboard-deep-telemetry-toggle"
              aria-expanded={deepOpen}
              onClick={() => setDeepOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-surface-hover"
            >
              <div>
                <h2 className="text-sm font-semibold text-ink">
                  Deep telemetry &amp; activity patterns
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  90-day usage heatmap, hourly demand profile ({effectiveTimezone}), generation
                  speed, auth method mix, and 7-day Cloud Billing reconciliation.
                </p>
              </div>
              {deepOpen ? (
                <ChevronDown className="size-4 shrink-0 text-mid" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronRight className="size-4 shrink-0 text-mid" strokeWidth={1.75} aria-hidden="true" />
              )}
            </button>

            {deepOpen ? (
              <div className="space-y-4 border-t border-line bg-paper/50 p-5">
                {hasRecentActivity ? (
                  <ActivityHeatmapPanel
                    days={data.activityHeatmap}
                    engagement={data.engagement}
                    velocity={data.velocity}
                    cacheHitRatePct={summary.cacheHitRatePct}
                    authMethodBreakdown={data.authMethodBreakdown}
                    timezone={effectiveTimezone}
                  />
                ) : (
                  <PrelineEmptyState title={NO_DATA} description={NO_DATA_HINT} />
                )}

                {hasRequests ? (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    <HourlyDemandTile
                      hourlySeries={data.hourlySeries ?? []}
                      timezone={effectiveTimezone}
                    />
                    <LiveVelocityCard velocity={data.velocity} />
                  </div>
                ) : null}

                {reconciliation && reconciliation.rows.length > 0 ? (
                  <div className="preline-card overflow-hidden">
                    <div className="flex items-center justify-between border-b border-line px-5 py-3">
                      <h3 className="text-[13.5px] font-semibold text-ink">
                        7-day GCP Cloud Billing reconciliation
                      </h3>
                      <ReconciliationStatusTag status={reconciliation.status} />
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[540px] border-collapse text-left text-xs xl:min-w-0">
                        <thead>
                          <tr>
                            <th className="ledger-th">Date</th>
                            <th className="ledger-th text-right">Gateway Est.</th>
                            <th className="ledger-th text-right">GCP Net Billed</th>
                            <th className="ledger-th text-right">Variance</th>
                            <th className="ledger-th text-right">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-line">
                          {reconciliation.rows.map((r) => (
                            <tr key={r.usageDate} className="transition-colors hover:bg-surface-hover">
                              <td className="whitespace-nowrap px-4 py-2.5 font-mono-tabular text-ink">
                                {formatShortDate(r.usageDate)}
                              </td>
                              <td
                                title={formatUsdSubtitle(r.gatewayEstimatedUsd, 2) ?? undefined}
                                className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-mid"
                              >
                                {fmtMoney(r.gatewayEstimatedUsd)}
                              </td>
                              <td
                                title={
                                  r.gcpBilledNetUsd !== null
                                    ? (formatUsdSubtitle(r.gcpBilledNetUsd, 2) ?? undefined)
                                    : undefined
                                }
                                className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-ink"
                              >
                                {r.gcpBilledNetUsd === null ? '—' : fmtMoney(r.gcpBilledNetUsd)}
                              </td>
                              <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono-tabular text-mid">
                                {r.variancePct === null
                                  ? '—'
                                  : `${r.variancePct >= 0 ? '+' : ''}${r.variancePct.toFixed(2)}%`}
                              </td>
                              <td className="whitespace-nowrap px-4 py-2.5 text-right">
                                <ReconciliationStatusTag status={r.status} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        </>
      )}

      <PolicyDrawer
        target={policyTarget}
        models={models}
        orgTimezone={effectiveTimezone}
        operatorEmail={approverEmail}
        onClose={() => setPolicyTarget(null)}
        onSaved={() => {
          setPolicyTarget(null);
          void loadStructure();
          void loadDashboard(true);
        }}
      />
    </div>
  );
}
