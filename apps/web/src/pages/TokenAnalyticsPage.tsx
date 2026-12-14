import { useCallback, useEffect, useState } from 'react';
import type {
  HierarchyTreeResponse,
  OpsCapabilities,
  ScopeType,
  ScopeUsageRow,
  TokenUsageAnalyticsResponse,
  UsageTimeRange,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  ChevronRight,
  Gauge,
  Search,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { getHierarchy, getUsageAnalytics } from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
import {
  DownloadIcon,
  RefreshCwIcon,
} from '../components/icons/ShadcnIcons';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  TokenBreakdownChart,
  type ChartMetricMode,
} from '../components/TokenBreakdownChart';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatPercent,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
} from '../utils/format';

type ProviderFilter = 'all' | 'google' | 'anthropic' | 'openai' | 'xai';
type ChildSort = 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';

export interface AnalyticsInitialScope {
  scopeType: ScopeType;
  scopeId: string;
}

interface TokenAnalyticsPageProps {
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  initialScope?: AnalyticsInitialScope | null;
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

const RANGE_OPTIONS: Array<{ id: UsageTimeRange; label: string }> = [
  { id: '1d', label: 'Today' },
  { id: '7d', label: '7D' },
  { id: '14d', label: '14D' },
  { id: '30d', label: '30D' },
  { id: 'mtd', label: 'MTD' },
];

export function TokenAnalyticsPage({
  userRole = null,
  userTeamId = null,
  initialScope = null,
}: TokenAnalyticsPageProps) {
  const { pushToast } = useToast();
  const isTeamManager = userRole === 'team_manager';

  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [scopeType, setScopeType] = useState<ScopeType>(
    initialScope?.scopeType ?? (isTeamManager ? 'team' : 'org'),
  );
  const [scopeId, setScopeId] = useState<string>(
    initialScope?.scopeId ?? (isTeamManager && userTeamId ? userTeamId : ''),
  );
  const [scopeLabel, setScopeLabel] = useState<string>('Organization');
  const [range, setRange] = useState<UsageTimeRange>('mtd');
  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [metricMode, setMetricMode] = useState<ChartMetricMode>('cost');

  // Server-side leaderboard pagination & search (handles 1,000+ children smoothly)
  const [childSearch, setChildSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [childSort, setChildSort] = useState<ChildSort>('spend_desc');
  const [childPage, setChildPage] = useState(1);
  const [childPageSize, setChildPageSize] = useState(25);

  const [analytics, setAnalytics] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(childSearch.trim());
      setChildPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [childSearch]);

  useEffect(() => {
    if (!initialScope) return;
    if (isTeamManager && (initialScope.scopeType === 'org' || initialScope.scopeType === 'bu')) {
      setScopeType('team');
      if (userTeamId) setScopeId(userTeamId);
      return;
    }
    setScopeType(initialScope.scopeType);
    setScopeId(initialScope.scopeId);
    setChildPage(1);
  }, [initialScope, isTeamManager, userTeamId]);

  // Lightweight Org -> BU -> Team structure (0 user rows loaded upfront!)
  useEffect(() => {
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((h) => {
        if (!active) return;
        setTree(h);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const loadAnalytics = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await getUsageAnalytics({
          scopeType,
          scopeId: scopeId || undefined,
          range,
          provider,
          childSearch: debouncedSearch || undefined,
          childSort,
          childPage,
          childPageSize,
        });
        setAnalytics(res);
        setScopeLabel(res.scope.scopeName);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load usage analytics');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [scopeType, scopeId, range, provider, debouncedSearch, childSort, childPage, childPageSize],
  );

  useEffect(() => {
    void loadAnalytics(false);
  }, [loadAnalytics]);

  function handleScopeChange(next: ScopeSelection) {
    setScopeType(next.scopeType);
    setScopeId(next.scopeId);
    setScopeLabel(next.label);
    setChildPage(1);
    setChildSearch('');
  }

  function handleDrillIntoRow(row: ScopeUsageRow) {
    if (row.scopeType === 'surface') return;
    if (isTeamManager && (row.scopeType === 'org' || row.scopeType === 'bu')) return;
    setScopeType(row.scopeType);
    setScopeId(row.scopeId);
    setScopeLabel(row.scopeName);
    setChildPage(1);
    setChildSearch('');
  }

  async function handleExportChargebackCsv() {
    if (!analytics) return;
    setExportingCsv(true);
    try {
      const fullRes = await getUsageAnalytics({
        scopeType,
        scopeId: scopeId || undefined,
        range,
        provider,
        childSearch: debouncedSearch || undefined,
        childSort,
        childPage: 1,
        childPageSize: 1000,
      });
      const headers = [
        'billing_month',
        'time_range',
        'parent_scope_type',
        'parent_scope_name',
        'child_scope_type',
        'child_scope_id',
        'child_scope_name',
        'cost_center',
        'requests',
        'downgraded_requests',
        'blocked_requests',
        'uncached_input_tokens',
        'cached_input_tokens',
        'cache_hit_rate_pct',
        'output_tokens',
        'thinking_tokens',
        'total_tokens',
        'input_cost_usd',
        'cached_input_cost_usd',
        'output_cost_usd',
        'thinking_cost_usd',
        'total_cost_usd',
        'cache_savings_usd',
        'downgrade_savings_usd',
        'effective_budget_usd',
        'budget_utilization_pct',
        'tpm_limit',
        'rpm_limit',
      ];
      const rows = fullRes.byChildScope.map((row) => [
        fullRes.forecast.billingMonth,
        fullRes.range,
        fullRes.scope.scopeType,
        fullRes.scope.scopeName,
        row.scopeType,
        row.scopeId,
        row.scopeName,
        row.costCenter ?? '',
        row.requestCount,
        row.downgradedCount,
        row.blockedCount,
        row.uncachedInputTokens,
        row.cachedInputTokens,
        row.cacheHitRatePct.toFixed(1),
        row.outputTokens,
        row.thinkingTokens,
        row.totalTokens,
        row.inputCostUsd.toFixed(6),
        row.cachedInputCostUsd.toFixed(6),
        row.outputCostUsd.toFixed(6),
        row.thinkingCostUsd.toFixed(6),
        row.totalUsd.toFixed(6),
        row.cacheSavingsUsd.toFixed(6),
        row.downgradeSavingsUsd.toFixed(6),
        row.effectiveLimitUsd !== null ? row.effectiveLimitUsd.toFixed(2) : '',
        row.utilizationPct !== null ? row.utilizationPct.toFixed(1) : '',
        row.tpmLimit ?? '',
        row.rpmLimit ?? '',
      ]);
      const csv = [
        headers.join(','),
        ...rows.map((r) => r.map(escapeCsvCell).join(',')),
      ].join('\r\n');
      const blob = new Blob([`${csv}\r\n`], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `agy-finops-chargeback-${fullRes.scope.scopeType}-${fullRes.range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: `Exported ${rows.length.toLocaleString('en-US')} chargeback rows`,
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

  if (loading && !analytics) return <LoadingLedger rows={6} />;
  if (error && !analytics) {
    return <ErrorBanner message={error} onRetry={() => void loadAnalytics(false)} />;
  }
  if (!analytics) return null;

  const { summary, forecast, scope } = analytics;
  const pagination = analytics.childPagination ?? {
    page: 1,
    pageSize: analytics.byChildScope.length || 25,
    total: analytics.byChildScope.length,
    totalPages: 1,
  };
  const totalCostForBar = Math.max(summary.totalUsd, 0.000001);
  const inputShare = summary.totalUsd > 0 ? (summary.inputCostUsd / totalCostForBar) * 100 : 0;
  const outputShare = summary.totalUsd > 0 ? (summary.outputCostUsd / totalCostForBar) * 100 : 0;
  const thinkShare = summary.totalUsd > 0 ? (summary.thinkingCostUsd / totalCostForBar) * 100 : 0;
  const cacheShare = summary.totalUsd > 0 ? (summary.cachedInputCostUsd / totalCostForBar) * 100 : 0;
  const totalOptimizationSavedUsd = summary.cacheSavingsUsd + summary.downgradeSavingsUsd;

  const allowedScopeTypes: ScopeType[] = isTeamManager
    ? ['team', 'user']
    : ['org', 'bu', 'team', 'user'];

  const childHeaderLabel =
    analytics.childScopeType === 'bu'
      ? 'Business units'
      : analytics.childScopeType === 'team'
        ? 'Teams'
        : analytics.childScopeType === 'user'
          ? 'Engineers'
          : 'Client surfaces';

  const mixSegments = [
    { label: 'Uncached In', share: inputShare, usd: summary.inputCostUsd, fill: 'bg-blue-5' },
    { label: 'Output', share: outputShare, usd: summary.outputCostUsd, fill: 'bg-blue-4' },
    { label: 'Thinking', share: thinkShare, usd: summary.thinkingCostUsd, fill: 'bg-blue-3' },
    { label: 'Cached In', share: cacheShare, usd: summary.cachedInputCostUsd, fill: 'bg-blue-2' },
  ];

  return (
    <div className="space-y-5" data-testid="token-analytics-page">
      {/* Pocket Studio Page Header & Scalable Async Scope Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            Usage
          </h1>
          <AsyncScopePicker
            tree={tree}
            value={{ scopeType, scopeId: scopeId || scope.scopeId, label: scopeLabel }}
            allowedScopeTypes={allowedScopeTypes}
            userTeamId={isTeamManager ? userTeamId : null}
            onChange={handleScopeChange}
          />
          {scope.tpmLimit || scope.rpmLimit ? (
            <span className="hidden items-center gap-1.5 rounded-lg bg-well px-2.5 py-1.5 font-mono-tabular text-[11.5px] text-mid lg:inline-flex">
              <Gauge className="size-3.5 text-plot" strokeWidth={1.75} />
              {scope.tpmLimit ? `${formatTokens(scope.tpmLimit)} TPM` : ''}
              {scope.tpmLimit && scope.rpmLimit ? ' · ' : ''}
              {scope.rpmLimit ? `${scope.rpmLimit} RPM` : ''}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            id="analytics-provider-filter"
            aria-label="Filter model provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value as ProviderFilter)}
            className="h-9 rounded-lg border border-line bg-card px-2.5 text-[13px] font-medium text-ink focus:border-plot focus:outline-none"
          >
            <option value="all">All providers</option>
            <option value="google">1P Gemini</option>
            <option value="anthropic">Anthropic</option>
            <option value="openai">OpenAI</option>
            <option value="xai">xAI Grok</option>
          </select>

          <div
            role="group"
            aria-label="Analytics time range"
            className="inline-flex h-9 items-center rounded-lg bg-well p-0.5 text-[12.5px]"
          >
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                id={`analytics-range-${opt.id}`}
                data-testid={`analytics-range-${opt.id}`}
                onClick={() => setRange(opt.id)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  range === opt.id
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            id="analytics-export-csv"
            data-testid="analytics-export-csv"
            disabled={exportingCsv}
            onClick={() => void handleExportChargebackCsv()}
            className="ledger-btn-secondary h-9 text-[13px]"
          >
            <DownloadIcon size={14} />
            {exportingCsv ? 'Exporting…' : 'CSV'}
          </button>

          <button
            type="button"
            id="analytics-refresh-btn"
            onClick={() => void loadAnalytics(true)}
            disabled={refreshing}
            aria-label="Refresh analytics"
            className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
          >
            <RefreshCwIcon size={15} spinning={refreshing} />
          </button>
        </div>
      </div>

      {forecast.anomalyDetected ? (
        <div
          role="alert"
          data-testid="analytics-anomaly-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-alert-border bg-status-alert-bg/60 px-4 py-3 text-[13px] text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.75} />
            <strong>Spend spike:</strong> Today ({formatCurrency(forecast.todaySpendUsd, 2)}) is{' '}
            <strong className="font-mono-tabular">{forecast.anomalyRatio.toFixed(1)}×</strong> the
            7-day average ({formatCurrency(forecast.rolling7dAvgUsd, 2)}/day).
          </span>
          <span className="font-mono-tabular text-[12px] text-mid">{scope.scopeName}</span>
        </div>
      ) : null}

      {/* 4 Pocket Studio Visual Summary Cards */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        <article className="ledger-surface flex flex-col justify-between p-6">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14.5px] font-semibold text-ink">Scoped spend</h3>
            {forecast.projectedEomPct !== null ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-tabular text-[12px] font-semibold',
                  forecast.projectedEomPct >= 100
                    ? 'bg-status-blocked-bg text-status-blocked'
                    : forecast.projectedEomPct >= 90
                      ? 'bg-status-downgraded-bg text-status-downgraded'
                      : 'bg-positive-soft text-positive',
                )}
              >
                <TrendingUp className="size-3" strokeWidth={2} />
                {forecast.projectedEomPct.toFixed(0)}% EOM
              </span>
            ) : null}
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span
              data-testid="analytics-total-usd"
              className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
            >
              {formatCurrency(summary.totalUsd, summary.totalUsd < 1 ? 4 : 2)}
            </span>
            {scope.effectiveLimitUsd !== null ? (
              <span className="font-mono-tabular text-[12.5px] text-muted">
                / {formatCurrency(scope.effectiveLimitUsd, 0)}
              </span>
            ) : null}
          </div>
          <p className="mt-3 font-mono-tabular text-[12.5px] text-mid">
            {formatCurrency(forecast.avgDailyBurnUsd, 2)}/day · Est. EOM{' '}
            <strong className="text-ink">{formatCurrency(forecast.projectedEomUsd, 0)}</strong>
          </p>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-6">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14.5px] font-semibold text-ink">4-way token mix</h3>
            <span
              data-testid="analytics-total-tokens"
              className="font-mono-tabular text-[12.5px] font-semibold text-ink"
            >
              {formatTokens(summary.totalTokens)} tok
            </span>
          </div>
          <div className="mt-4 flex h-6 gap-1">
            {summary.totalUsd > 0 ? (
              mixSegments
                .filter((s) => s.share > 0)
                .map((s) => (
                  <span
                    key={s.label}
                    title={`${s.label}: ${formatCurrency(s.usd, 4)} (${s.share.toFixed(1)}%)`}
                    className={cn('rounded-md hatch', s.fill)}
                    style={{ flexGrow: Math.max(s.share, 2) }}
                  />
                ))
            ) : (
              <span className="flex-1 rounded-md bg-well" />
            )}
          </div>
          <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 font-mono-tabular text-[11.5px]">
            {mixSegments.map((s) => (
              <div key={s.label} className="flex items-center justify-between gap-1">
                <span className="flex items-center gap-1.5 text-mid">
                  <span className={cn('size-2 rounded-[2px]', s.fill)} />
                  <span className="truncate">{s.label}</span>
                </span>
                <span className="text-ink">{formatCurrency(s.usd, 2)}</span>
              </div>
            ))}
          </div>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-6">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14.5px] font-semibold text-ink">Optimization ROI</h3>
            <span className="pocket-chip-positive">
              <TrendingDown className="size-3" strokeWidth={2} />
              {formatPercent(summary.cacheHitRatePct)} cache
            </span>
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-positive">
              {formatCurrency(totalOptimizationSavedUsd, totalOptimizationSavedUsd < 1 ? 4 : 2)}
            </span>
            <span className="text-[12.5px] text-muted">avoided</span>
          </div>
          <p className="mt-3 font-mono-tabular text-[12px] text-mid">
            Cache {formatCurrency(summary.cacheSavingsUsd, 2)} · Downgrade{' '}
            {formatCurrency(summary.downgradeSavingsUsd, 2)}
          </p>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-6">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[14.5px] font-semibold text-ink">Unit economics</h3>
            <span className="font-mono-tabular text-[12px] text-muted">
              {summary.requestCount.toLocaleString('en-US')} reqs
            </span>
          </div>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink">
              {formatCurrency(summary.avgCostPerRequestUsd, 4)}
            </span>
            <span className="text-[12.5px] text-muted">/ req</span>
          </div>
          <p className="mt-3 font-mono-tabular text-[12px] text-mid">
            {formatTokens(summary.avgTokensPerRequest)} tok/req · {summary.activeUsersCount} active
          </p>
        </article>
      </section>

      {/* Main Stacked 4-Way Daily Breakdown Chart */}
      <section className="ledger-surface p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4">
          <div>
            <h2 className="text-[16px] font-semibold text-ink">Daily token &amp; cost breakdown</h2>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1 font-mono-tabular text-[12px] text-mid">
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-5" />
                Uncached In {formatCurrency(summary.inputCostUsd, 2)}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-4" />
                Output {formatCurrency(summary.outputCostUsd, 2)}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-3" />
                Thinking {formatCurrency(summary.thinkingCostUsd, 2)}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2.5 rounded-[3px] bg-blue-2" />
                Cached In {formatCurrency(summary.cachedInputCostUsd, 2)}
              </span>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Chart metric mode"
            className="inline-flex rounded-lg bg-well p-0.5 text-[12.5px]"
          >
            <button
              type="button"
              id="analytics-chart-mode-cost"
              data-testid="analytics-chart-mode-cost"
              role="tab"
              aria-selected={metricMode === 'cost'}
              onClick={() => setMetricMode('cost')}
              className={cn(
                'rounded-md px-3 py-1 font-medium transition-colors',
                metricMode === 'cost'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Cost (USD)
            </button>
            <button
              type="button"
              id="analytics-chart-mode-tokens"
              data-testid="analytics-chart-mode-tokens"
              role="tab"
              aria-selected={metricMode === 'tokens'}
              onClick={() => setMetricMode('tokens')}
              className={cn(
                'rounded-md px-3 py-1 font-medium transition-colors',
                metricMode === 'tokens'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Tokens
            </button>
          </div>
        </div>

        <TokenBreakdownChart data={analytics.dailySeries} metricMode={metricMode} />
      </section>

      {/* Server-Paginated Child-Scope Chargeback Leaderboard (1,000+ User Ready) */}
      <section className="ledger-surface overflow-hidden" data-testid="analytics-scope-table">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[15.5px] font-semibold text-ink">{childHeaderLabel}</h2>
            <span className="font-mono-tabular text-[12.5px] text-muted">
              {pagination.total.toLocaleString('en-US')}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
                strokeWidth={1.75}
              />
              <input
                type="text"
                value={childSearch}
                onChange={(e) => setChildSearch(e.target.value)}
                placeholder={`Filter ${childHeaderLabel.toLowerCase()}…`}
                className="h-8 w-52 rounded-lg border border-line bg-paper pr-3 pl-8 text-[12.5px] text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
              />
            </div>

            <select
              aria-label="Sort breakdown"
              value={childSort}
              onChange={(e) => {
                setChildSort(e.target.value as ChildSort);
                setChildPage(1);
              }}
              className="h-8 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
            >
              <option value="spend_desc">Highest spend</option>
              <option value="tokens_desc">Most tokens</option>
              <option value="requests_desc">Most requests</option>
              <option value="name_asc">Name A–Z</option>
            </select>
          </div>
        </div>

        {analytics.byChildScope.length === 0 ? (
          <EmptyState
            title="No matching records"
            description="Adjust the filter, scope, or timeframe."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[960px] border-collapse text-left text-[12.5px]">
                <thead>
                  <tr>
                    <th className="ledger-th">Scope</th>
                    <th className="ledger-th text-right">Requests</th>
                    <th className="ledger-th text-right">Uncached In</th>
                    <th className="ledger-th text-right">Cached In</th>
                    <th className="ledger-th text-right">Output</th>
                    <th className="ledger-th text-right">Thinking</th>
                    <th className="ledger-th text-right">Total USD</th>
                    <th className="ledger-th w-40">Budget</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {analytics.byChildScope.map((row) => {
                    const clickable = row.scopeType !== 'surface';
                    return (
                      <tr
                        key={row.scopeId}
                        data-testid={`analytics-child-row-${row.scopeId}`}
                        onClick={() => clickable && handleDrillIntoRow(row)}
                        className={cn(
                          'transition-colors hover:bg-surface-hover',
                          clickable && 'cursor-pointer',
                        )}
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-ink">{row.scopeName}</span>
                            {clickable ? (
                              <ChevronRight className="size-3.5 text-muted" strokeWidth={1.75} />
                            ) : null}
                          </div>
                          {row.subtitle ? (
                            <p className="truncate font-mono-tabular text-[11px] text-muted">
                              {row.subtitle}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular text-mid">
                          {row.requestCount.toLocaleString('en-US')}
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular">
                          <div className="text-ink">{formatTokens(row.uncachedInputTokens)}</div>
                          <div className="text-[11px] text-muted">
                            {formatCurrency(row.inputCostUsd, 3)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular">
                          <div className="text-positive">
                            {formatTokens(row.cachedInputTokens)} ({row.cacheHitRatePct.toFixed(0)}%)
                          </div>
                          <div className="text-[11px] text-muted">
                            {formatCurrency(row.cachedInputCostUsd, 3)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular">
                          <div className="text-ink">{formatTokens(row.outputTokens)}</div>
                          <div className="text-[11px] text-muted">
                            {formatCurrency(row.outputCostUsd, 3)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular">
                          <div className="text-ink">{formatTokens(row.thinkingTokens)}</div>
                          <div className="text-[11px] text-muted">
                            {formatCurrency(row.thinkingCostUsd, 3)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular font-semibold text-ink">
                          {formatCurrency(row.totalUsd, 3)}
                        </td>
                        <td className="px-4 py-3">
                          {row.effectiveLimitUsd !== null && row.utilizationPct !== null ? (
                            <div className="space-y-1">
                              <div className="flex justify-between font-mono-tabular text-[11px]">
                                <span className="text-muted">
                                  {formatCurrency(row.effectiveLimitUsd, 0)}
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
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {pagination.total > pagination.pageSize || pagination.page > 1 ? (
              <PaginationBar
                page={pagination.page}
                pageSize={pagination.pageSize}
                total={pagination.total}
                totalPages={pagination.totalPages}
                itemLabel={childHeaderLabel.toLowerCase()}
                onPageChange={setChildPage}
                onPageSizeChange={(sz) => {
                  setChildPageSize(sz);
                  setChildPage(1);
                }}
              />
            ) : null}
          </>
        )}
      </section>

      {/* Model Attribution Table */}
      <section className="ledger-surface overflow-hidden" data-testid="analytics-model-table">
        <div className="flex items-center justify-between border-b border-line px-6 py-4">
          <h2 className="text-[15.5px] font-semibold text-ink">Model pricing attribution</h2>
          <span className="font-mono-tabular text-[12px] text-muted">
            {analytics.byModel.length} active model{analytics.byModel.length === 1 ? '' : 's'}
          </span>
        </div>

        {analytics.byModel.length === 0 ? (
          <EmptyState
            title="No model usage in this window"
            description="Adjust scope or timeframe to inspect per-model token attribution."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr>
                  <th className="ledger-th">Model</th>
                  <th className="ledger-th text-right">Requests</th>
                  <th className="ledger-th text-right">Uncached In</th>
                  <th className="ledger-th text-right">Cached In</th>
                  <th className="ledger-th text-right">Output</th>
                  <th className="ledger-th text-right">Thinking</th>
                  <th className="ledger-th text-right">Total USD</th>
                  <th className="ledger-th w-28">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {analytics.byModel.map((m) => (
                  <tr key={m.modelId} className="transition-colors hover:bg-surface-hover">
                    <td className="px-4 py-3">
                      <p className="font-medium text-ink">{m.displayName}</p>
                      <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
                        <StatusTag
                          label={m.isFirstParty ? '1P' : '3P'}
                          tone={m.isFirstParty ? 'healthy' : 'cobalt'}
                          mono
                        />
                        <span>{formatProviderLabel(m.provider)}</span>
                        <span>·</span>
                        <span>{formatTierLabel(m.tier)}</span>
                      </p>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular text-mid">
                      {m.requestCount.toLocaleString('en-US')}
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular">
                      <div className="text-ink">{formatTokens(m.uncachedInputTokens)}</div>
                      <div className="text-[11px] text-muted">
                        {formatCurrency(m.inputCostUsd, 3)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular">
                      <div className="text-positive">
                        {formatTokens(m.cachedInputTokens)} ({m.cacheHitRatePct.toFixed(0)}%)
                      </div>
                      <div className="text-[11px] text-muted">
                        {formatCurrency(m.cachedInputCostUsd, 3)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular">
                      <div className="text-ink">{formatTokens(m.outputTokens)}</div>
                      <div className="text-[11px] text-muted">
                        {formatCurrency(m.outputCostUsd, 3)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular">
                      <div className="text-ink">{formatTokens(m.thinkingTokens)}</div>
                      <div className="text-[11px] text-muted">
                        {formatCurrency(m.thinkingCostUsd, 3)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular font-semibold text-ink">
                      {formatCurrency(m.totalUsd, 3)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                          <div
                            style={{ width: `${Math.min(100, m.sharePct)}%` }}
                            className={cn(
                              'h-full rounded-full hatch',
                              m.isFirstParty ? 'bg-blue-4' : 'bg-blue-5',
                            )}
                          />
                        </div>
                        <span className="w-8 text-right font-mono-tabular text-[11px] text-muted">
                          {m.sharePct.toFixed(0)}%
                        </span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
