import { useCallback, useEffect, useMemo, useState } from 'react';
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
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { getHierarchy, getUsageAnalytics } from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import {
  ArrowRightIcon,
  DownloadIcon,
  LayersIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
} from '../components/icons/ShadcnIcons';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PlotReveal, usePlotFigure, usePlotPhase } from '../components/plot-reveal';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  TokenBreakdownChart,
  type ChartMetricMode,
} from '../components/TokenBreakdownChart';
import {
  formatCurrency,
  formatPercent,
  formatProviderLabel,
  formatScopeLabel,
  formatTierLabel,
  formatTokens,
} from '../utils/format';

type ProviderFilter = 'all' | 'google' | 'anthropic' | 'openai' | 'xai';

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

function AnalyticsInfoBadge({ tip }: { tip: string }) {
  return (
    <span
      title={tip}
      data-plot=""
      data-plot-kind="image"
      className="grid size-4 shrink-0 place-items-center rounded-full border-[1.5px] border-muted/70 text-[9.5px] leading-none font-semibold text-muted"
    >
      i
    </span>
  );
}

function ScopedSpendTile({
  summary,
  forecast,
  scope,
}: {
  summary: TokenUsageAnalyticsResponse['summary'];
  forecast: TokenUsageAnalyticsResponse['forecast'];
  scope: TokenUsageAnalyticsResponse['scope'];
}) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Scoped Spend</span>
          <AnalyticsInfoBadge tip="Settled spend for the selected scope plus end-of-month burn projection" />
        </h3>
        {forecast.projectedEomPct !== null ? (
          <span
            data-plot="change"
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono-tabular text-[12px] leading-4 font-semibold ${
              forecast.projectedEomPct >= 100
                ? 'bg-status-blocked-bg text-status-blocked'
                : forecast.projectedEomPct >= 90
                  ? 'bg-status-downgraded-bg text-status-downgraded'
                  : 'bg-positive-soft text-positive'
            }`}
          >
            <TrendingUp className="h-3 w-3" strokeWidth={2} />
            {figure(`${forecast.projectedEomPct.toFixed(0)}% EOM`)}
          </span>
        ) : null}
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span
          data-plot="metric"
          data-testid="analytics-total-usd"
          className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
        >
          {figure(formatCurrency(summary.totalUsd, summary.totalUsd < 1 ? 4 : 2))}
        </span>
        {scope.effectiveLimitUsd !== null ? (
          <span data-plot="" className="font-mono-tabular text-[12.5px] text-muted">
            / {figure(formatCurrency(scope.effectiveLimitUsd, 0))}
          </span>
        ) : null}
      </div>
      <div className="mt-4 space-y-0.5 text-[12px] text-mid">
        <p data-plot="" className="font-mono-tabular">
          Burn {figure(formatCurrency(forecast.avgDailyBurnUsd, 2))}/day · Est. EOM{' '}
          <strong className="text-ink">{figure(formatCurrency(forecast.projectedEomUsd, 2))}</strong>
        </p>
        {forecast.projectedHardStopDate ? (
          <p className="font-mono-tabular text-[11.5px] text-status-blocked">
            100% hard-stop projected {forecast.projectedHardStopDate}
          </p>
        ) : forecast.projectedDowngradeDate ? (
          <p className="font-mono-tabular text-[11.5px] text-status-downgraded">
            90% downgrade projected {forecast.projectedDowngradeDate}
          </p>
        ) : (
          <p className="text-[11.5px] text-muted">
            Day {forecast.daysElapsed} of {forecast.daysInMonth} ({forecast.billingMonth})
          </p>
        )}
      </div>
    </article>
  );
}

function TokenMixTile({
  summary,
  inputShare,
  outputShare,
  thinkShare,
  cacheShare,
}: {
  summary: TokenUsageAnalyticsResponse['summary'];
  inputShare: number;
  outputShare: number;
  thinkShare: number;
  cacheShare: number;
}) {
  const sketch = usePlotPhase() === 'sketch';
  const figure = usePlotFigure();
  const segments = [
    {
      label: 'Uncached In',
      share: inputShare,
      cost: summary.inputCostUsd,
      fill: 'bg-blue-5',
      valueClass: 'text-ink',
    },
    {
      label: 'Output',
      share: outputShare,
      cost: summary.outputCostUsd,
      fill: 'bg-blue-4',
      valueClass: 'text-ink',
    },
    {
      label: 'Thinking',
      share: thinkShare,
      cost: summary.thinkingCostUsd,
      fill: 'bg-blue-3',
      valueClass: 'text-ink',
    },
    {
      label: 'Cached In',
      share: cacheShare,
      cost: summary.cachedInputCostUsd,
      fill: 'bg-blue-2',
      valueClass: 'text-positive',
    },
  ];
  const hasAnyCost = summary.totalUsd > 0;

  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Token Pricing Mix</span>
          <AnalyticsInfoBadge tip="Proportional USD spend across Uncached Input, Output, Thinking, and Cached Input" />
        </h3>
        <span
          data-plot="metric"
          data-testid="analytics-total-tokens"
          className="font-mono-tabular text-[12.5px] font-semibold text-ink"
        >
          {figure(`${formatTokens(summary.totalTokens)} tok`)}
        </span>
      </div>

      {/* Pocket Studio Striped Stacked Mix Bar */}
      <div data-plot="mix" className="mt-4 flex h-6 gap-1">
        {hasAnyCost ? (
          segments
            .filter((s) => sketch || s.share > 0)
            .map((s) => (
              <span
                key={s.label}
                title={`${s.label}: ${formatCurrency(s.cost, 4)} (${s.share.toFixed(1)}%)`}
                className={`rounded-md hatch ${s.fill}`}
                style={{ flexGrow: sketch ? 1 : Math.max(s.share, 2) }}
              />
            ))
        ) : (
          <span className="flex-1 rounded-md bg-well" />
        )}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono-tabular text-[11.5px]">
        {segments.map((s) => (
          <div key={s.label} className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1.5 text-mid">
              <span className={`size-2.5 shrink-0 rounded-[3px] ${s.fill}`} />
              <span className="truncate">{s.label}</span>
            </span>
            <span data-plot="" className={`font-medium ${s.valueClass}`}>
              {figure(formatCurrency(s.cost, 3))}
            </span>
          </div>
        ))}
      </div>
    </article>
  );
}

function FinOpsSavingsTile({
  summary,
  totalOptimizationSavedUsd,
}: {
  summary: TokenUsageAnalyticsResponse['summary'];
  totalOptimizationSavedUsd: number;
}) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">FinOps Savings</span>
          <AnalyticsInfoBadge tip="Combined cost avoided from Prompt Cache hits and 90% auto-downgrade routing" />
        </h3>
        <span data-plot="change" className="pocket-chip-positive">
          <TrendingDown className="h-3 w-3" strokeWidth={2} />
          {figure(`${formatPercent(summary.cacheHitRatePct)} cache`)}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span
          data-plot="metric"
          className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-positive"
        >
          {figure(
            formatCurrency(totalOptimizationSavedUsd, totalOptimizationSavedUsd < 1 ? 4 : 2),
          )}
        </span>
        <span data-plot="" className="text-[12.5px] text-muted">
          avoided
        </span>
      </div>
      <div className="mt-4 space-y-1 font-mono-tabular text-[11.5px] text-mid">
        <div className="flex items-center justify-between">
          <span>Prompt Cache ({formatTokens(summary.cachedInputTokens)})</span>
          <span data-plot="" className="font-semibold text-ink">
            {figure(formatCurrency(summary.cacheSavingsUsd, 4))}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span>90% Downgrade ({summary.downgradedCount} reqs)</span>
          <span data-plot="" className="font-semibold text-ink">
            {figure(formatCurrency(summary.downgradeSavingsUsd, 4))}
          </span>
        </div>
      </div>
    </article>
  );
}

function UnitEconomicsTile({ summary }: { summary: TokenUsageAnalyticsResponse['summary'] }) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Unit Economics</span>
          <AnalyticsInfoBadge tip="Average settled cost and token intensity per gateway request" />
        </h3>
        <span data-plot="" className="font-mono-tabular text-[12px] text-muted">
          {figure(`${summary.requestCount.toLocaleString('en-US')} reqs`)}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span
          data-plot="metric"
          className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
        >
          {figure(formatCurrency(summary.avgCostPerRequestUsd, 4))}
        </span>
        <span data-plot="" className="text-[12.5px] text-muted">
          / request
        </span>
      </div>
      <div className="mt-4 space-y-1 font-mono-tabular text-[11.5px] text-mid">
        <div className="flex items-center justify-between">
          <span>Avg tok / req · Active users</span>
          <span data-plot="" className="font-semibold text-ink">
            {figure(`${formatTokens(summary.avgTokensPerRequest)} · ${summary.activeUsersCount}`)}
          </span>
        </div>
        <div className="flex items-center justify-between">
          <span>Pro / Frontier spend share</span>
          <span data-plot="" className="font-semibold text-ink">
            {figure(formatPercent(summary.frontierSharePct))}
          </span>
        </div>
      </div>
    </article>
  );
}

export function TokenAnalyticsPage({
  capabilities,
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
  const [range, setRange] = useState<UsageTimeRange>('mtd');
  const [provider, setProvider] = useState<ProviderFilter>('all');
  const [metricMode, setMetricMode] = useState<ChartMetricMode>('cost');

  const [analytics, setAnalytics] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plotRun, setPlotRun] = useState(1);
  const [isReplay, setIsReplay] = useState(false);

  // Sync drill-down scope from Budget Hierarchy / Overview links
  useEffect(() => {
    if (!initialScope) return;
    if (isTeamManager && (initialScope.scopeType === 'org' || initialScope.scopeType === 'bu')) {
      setScopeType('team');
      if (userTeamId) setScopeId(userTeamId);
      return;
    }
    setScopeType(initialScope.scopeType);
    setScopeId(initialScope.scopeId);
  }, [initialScope, isTeamManager, userTeamId]);

  // Load hierarchy once for cascading scope selector dropdowns
  useEffect(() => {
    let active = true;
    getHierarchy()
      .then((h) => {
        if (!active) return;
        setTree(h);
      })
      .catch(() => {
        // Non-fatal: analytics endpoint still resolves default scope
      });
    return () => {
      active = false;
    };
  }, []);

  // Build valid scope entities for the selected scopeType
  const scopeOptions = useMemo(() => {
    if (!tree) return [] as Array<{ id: string; label: string }>;
    const out: Array<{ id: string; label: string }> = [];
    for (const org of tree.organizations) {
      if (scopeType === 'org') {
        out.push({
          id: org.orgId,
          label: `${org.name}${org.costCenter ? ` (${org.costCenter})` : ''}`,
        });
      }
      for (const bu of org.businessUnits) {
        if (scopeType === 'bu') {
          out.push({
            id: bu.buId,
            label: `${bu.name}${bu.costCenter ? ` · ${bu.costCenter}` : ''}`,
          });
        }
        for (const team of bu.teams) {
          if (isTeamManager && userTeamId && team.teamId !== userTeamId) continue;
          if (scopeType === 'team') {
            out.push({ id: team.teamId, label: `${team.name} — ${bu.name}` });
          }
          if (scopeType === 'user') {
            for (const u of team.users) {
              out.push({ id: u.userId, label: `${u.displayName} (${u.email})` });
            }
          }
        }
      }
    }
    return out;
  }, [tree, scopeType, isTeamManager, userTeamId]);

  // Ensure scopeId stays aligned whenever scopeType changes
  useEffect(() => {
    if (scopeOptions.length === 0) return;
    if (!scopeId || !scopeOptions.some((o) => o.id === scopeId)) {
      setScopeId(scopeOptions[0].id);
    }
  }, [scopeOptions, scopeId]);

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
        });
        setAnalytics(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load FinOps token analytics');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [scopeType, scopeId, range, provider],
  );

  useEffect(() => {
    void loadAnalytics(false);
  }, [loadAnalytics]);

  function handleDrillIntoRow(row: ScopeUsageRow) {
    if (row.scopeType === 'surface') return;
    if (isTeamManager && (row.scopeType === 'org' || row.scopeType === 'bu')) return;
    setScopeType(row.scopeType);
    setScopeId(row.scopeId);
  }

  function handleExportChargebackCsv() {
    if (!analytics) return;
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

    const rows = analytics.byChildScope.map((row) => [
      analytics.forecast.billingMonth,
      analytics.range,
      analytics.scope.scopeType,
      analytics.scope.scopeName,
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
    link.download = `agy-finops-chargeback-${analytics.scope.scopeType}-${analytics.range}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    pushToast({
      variant: 'success',
      title: `Exported ${rows.length} chargeback rows to CSV`,
      description: `Includes separate Input, Cached, Output, and Thinking token & USD columns.`,
    });
  }

  if (loading && !analytics) return <LoadingLedger rows={6} />;
  if (error && !analytics) {
    return <ErrorBanner message={error} onRetry={() => void loadAnalytics(false)} />;
  }
  if (!analytics) return null;

  const { summary, forecast, scope, litellmNative } = analytics;
  const totalCostForBar = Math.max(summary.totalUsd, 0.000001);
  const inputShare = summary.totalUsd > 0 ? (summary.inputCostUsd / totalCostForBar) * 100 : 0;
  const cacheShare = summary.totalUsd > 0 ? (summary.cachedInputCostUsd / totalCostForBar) * 100 : 0;
  const outputShare = summary.totalUsd > 0 ? (summary.outputCostUsd / totalCostForBar) * 100 : 0;
  const thinkShare = summary.totalUsd > 0 ? (summary.thinkingCostUsd / totalCostForBar) * 100 : 0;
  const totalOptimizationSavedUsd = summary.cacheSavingsUsd + summary.downgradeSavingsUsd;

  const allowedScopeTypes: Array<{ id: ScopeType; label: string }> = isTeamManager
    ? [
        { id: 'team', label: 'My Team' },
        { id: 'user', label: 'Team Engineer' },
      ]
    : [
        { id: 'org', label: 'Organization' },
        { id: 'bu', label: 'Business Unit' },
        { id: 'team', label: 'Team' },
        { id: 'user', label: 'Engineer' },
      ];

  const childHeaderLabel =
    analytics.childScopeType === 'bu'
      ? 'Business Unit / Cost Center Chargeback'
      : analytics.childScopeType === 'team'
        ? 'Team Showback & LiteLLM Velocity Limits'
        : analytics.childScopeType === 'user'
          ? 'Engineer Consumption & Rate Limits'
          : 'Client Surface Breakdown';

  return (
    <div className="space-y-6" data-testid="token-analytics-page">
      {/* Interactive Cascading Scope & Timeframe Filter Bar */}
      <section className="ledger-surface p-4">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-mid">
              <LayersIcon size={15} className="text-plot" />
              <span>Scope:</span>
            </div>

            <select
              id="analytics-scope-type"
              data-testid="analytics-scope-type"
              aria-label="Filter scope level"
              value={scopeType}
              onChange={(e) => {
                setScopeType(e.target.value as ScopeType);
                setScopeId('');
              }}
              className="ledger-input h-9 w-36 py-1 text-xs font-medium"
            >
              {allowedScopeTypes.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              id="analytics-scope-entity"
              data-testid="analytics-scope-entity"
              aria-label="Filter scope entity"
              value={scopeId || scope.scopeId}
              onChange={(e) => setScopeId(e.target.value)}
              className="ledger-input h-9 min-w-[220px] max-w-[320px] py-1 text-xs"
            >
              {scopeOptions.length > 0 ? (
                scopeOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))
              ) : (
                <option value={scope.scopeId}>{scope.scopeName}</option>
              )}
            </select>

            <select
              id="analytics-provider-filter"
              aria-label="Filter model provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderFilter)}
              className="ledger-input h-9 w-36 py-1 text-xs"
            >
              <option value="all">All Providers</option>
              <option value="google">1P Gemini</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
              <option value="xai">xAI Grok</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Analytics time range"
              className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
            >
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  id={`analytics-range-${opt.id}`}
                  data-testid={`analytics-range-${opt.id}`}
                  onClick={() => setRange(opt.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    range === opt.id
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              id="analytics-export-csv"
              data-testid="analytics-export-csv"
              onClick={handleExportChargebackCsv}
              className="ledger-btn-secondary h-9 py-1 text-xs"
            >
              <DownloadIcon size={14} />
              Chargeback CSV
            </button>

            <button
              type="button"
              id="analytics-refresh-btn"
              onClick={() => void loadAnalytics(true)}
              disabled={refreshing}
              className="ledger-btn-secondary h-9 py-1 text-xs"
            >
              <RefreshCwIcon size={14} spinning={refreshing} />
              Refresh
            </button>
          </div>
        </div>

        {/* Active Scope Breadcrumb & Rate-Limit Strip */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-xs text-ink-secondary">
          <div className="flex flex-wrap items-center gap-2">
            <StatusTag label={formatScopeLabel(scope.scopeType)} tone="cobalt" mono />
            <span className="font-semibold text-ink-primary">{scope.scopeName}</span>
            {scope.costCenter ? (
              <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[11px] text-ink-muted">
                {scope.costCenter}
              </span>
            ) : null}
            {scope.tpmLimit || scope.rpmLimit ? (
              <span className="inline-flex items-center gap-1 rounded border border-border bg-surface-subtle px-2 py-0.5 font-mono-tabular text-[11px] text-ink-secondary">
                <Gauge className="h-3 w-3 text-accent" />
                LiteLLM Limits:
                {scope.tpmLimit ? ` ${formatTokens(scope.tpmLimit)} TPM` : ''}
                {scope.rpmLimit ? ` · ${scope.rpmLimit} RPM` : ''}
                {scope.maxParallelRequests ? ` · ${scope.maxParallelRequests} parallel` : ''}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <StatusTag
              label={analytics.source === 'bigquery' ? 'BigQuery Plane A' : 'SQL Ledger'}
              tone={analytics.source === 'bigquery' ? 'healthy' : 'neutral'}
              mono
            />
            {litellmNative.connected ? (
              <StatusTag
                label={`LiteLLM Synced (${litellmNative.syncedTeamsCount} teams)`}
                tone="healthy"
                mono
              />
            ) : null}
          </div>
        </div>
      </section>

      {/* Spend Anomaly Alert Strip (fires when today >= 2x 7-day rolling burn) */}
      {forecast.anomalyDetected ? (
        <div
          role="alert"
          data-testid="analytics-anomaly-banner"
          className="ledger-surface flex flex-wrap items-center justify-between gap-3 border-status-alert-border bg-status-alert-bg/65 px-4 py-3 text-xs"
        >
          <div className="flex items-center gap-2.5 text-status-alert">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              <strong className="font-semibold">Daily Spend Anomaly Detected:</strong> Today&apos;s
              burn ({formatCurrency(forecast.todaySpendUsd, 2)}) is{' '}
              <strong className="font-mono-tabular">{forecast.anomalyRatio.toFixed(1)}×</strong> the
              7-day rolling average ({formatCurrency(forecast.rolling7dAvgUsd, 2)}/day) for{' '}
              <strong>{scope.scopeName}</strong>.
            </span>
          </div>
          <span className="font-mono-tabular text-[11px] text-ink-secondary">
            Inspect top engineers or apply LiteLLM TPM/RPM limits
          </span>
        </div>
      ) : null}

      {/* Pocket Studio 4-Card Executive FinOps Strip with Blue-Pencil PlotReveal */}
      <section
        aria-label="FinOps Token & Cost KPIs"
        className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"
      >
        <PlotReveal
          key={`an-kpi-1-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 120 : 0}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <ScopedSpendTile summary={summary} forecast={forecast} scope={scope} />
        </PlotReveal>

        <PlotReveal
          key={`an-kpi-2-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 420 : 75}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <TokenMixTile
            summary={summary}
            inputShare={inputShare}
            outputShare={outputShare}
            thinkShare={thinkShare}
            cacheShare={cacheShare}
          />
        </PlotReveal>

        <PlotReveal
          key={`an-kpi-3-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 720 : 150}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <FinOpsSavingsTile
            summary={summary}
            totalOptimizationSavedUsd={totalOptimizationSavedUsd}
          />
        </PlotReveal>

        <PlotReveal
          key={`an-kpi-4-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 1020 : 225}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <UnitEconomicsTile summary={summary} />
        </PlotReveal>
      </section>

      {/* Main Stacked Chart: Separate Input / Cached Input / Output / Thinking */}
      <section className="ledger-surface p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
          <div>
            <h2 className="text-[16px] leading-6 font-semibold text-ink">
              Daily Token &amp; Pricing Breakdown — Uncached Input · Output · Thinking · Cached
            </h2>
            <p className="mt-1 text-[13px] text-mid">
              Separates discounted cache reads from full-price input, completion output, and
              reasoning tokens so Finance sees exact cost drivers.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div
              role="tablist"
              aria-label="Chart metric mode"
              className="inline-flex rounded-lg border border-line bg-well p-0.5"
            >
              <button
                type="button"
                id="analytics-chart-mode-cost"
                data-testid="analytics-chart-mode-cost"
                role="tab"
                aria-selected={metricMode === 'cost'}
                onClick={() => setMetricMode('cost')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  metricMode === 'cost'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink'
                }`}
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
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  metricMode === 'tokens'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                Token Volume
              </button>
            </div>
          </div>
        </div>

        {/* Legend Strip */}
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono-tabular text-xs">
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-5" />
            Uncached Input:{' '}
            <strong className="text-ink">
              {formatTokens(summary.uncachedInputTokens)}
            </strong>{' '}
            ({formatCurrency(summary.inputCostUsd, 4)})
          </span>
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-4" />
            Output:{' '}
            <strong className="text-ink">{formatTokens(summary.outputTokens)}</strong> (
            {formatCurrency(summary.outputCostUsd, 4)})
          </span>
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-3" />
            Thinking:{' '}
            <strong className="text-ink">{formatTokens(summary.thinkingTokens)}</strong> (
            {formatCurrency(summary.thinkingCostUsd, 4)})
          </span>
          <span className="flex items-center gap-1.5 text-mid">
            <span className="size-2.5 rounded-[3px] bg-blue-2" />
            Cached Input:{' '}
            <strong className="text-positive">
              {formatTokens(summary.cachedInputTokens)}
            </strong>{' '}
            ({formatCurrency(summary.cachedInputCostUsd, 4)})
          </span>
        </div>

        <div className="mt-4">
          <TokenBreakdownChart data={analytics.dailySeries} metricMode={metricMode} />
        </div>
      </section>

      {/* Scope Chargeback / Showback Leaderboard Table */}
      <section className="ledger-surface overflow-hidden" data-testid="analytics-scope-table">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">{childHeaderLabel}</h2>
            <p className="text-xs text-ink-muted">
              {analytics.childScopeType !== 'surface'
                ? 'Click any row to drill down into that scope. Includes separate token pricing and LiteLLM rate-limit status.'
                : 'Breakdown of inference requests across IDE, CLI, and API surfaces.'}
            </p>
          </div>
          <span className="font-mono-tabular text-xs text-ink-muted">
            {analytics.byChildScope.length} item{analytics.byChildScope.length === 1 ? '' : 's'}
          </span>
        </div>

        {analytics.byChildScope.length === 0 ? (
          <EmptyState
            title="No scoped usage recorded in this window"
            description="Expand the timeframe or select a broader organization/business unit scope."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1040px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Scope / Cost Center</th>
                  <th className="ledger-th text-right">Requests</th>
                  <th className="ledger-th text-right">Uncached Input</th>
                  <th className="ledger-th text-right">Cached Input</th>
                  <th className="ledger-th text-right">Output</th>
                  <th className="ledger-th text-right">Thinking</th>
                  <th className="ledger-th text-right">Total Cost</th>
                  <th className="ledger-th w-40">Monthly Budget</th>
                  <th className="ledger-th text-right">LiteLLM Limits</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {analytics.byChildScope.map((row) => {
                  const clickable = row.scopeType !== 'surface';
                  return (
                    <tr
                      key={row.scopeId}
                      data-testid={`analytics-child-row-${row.scopeId}`}
                      onClick={() => clickable && handleDrillIntoRow(row)}
                      className={`transition-colors hover:bg-surface-hover ${
                        clickable ? 'cursor-pointer' : ''
                      }`}
                    >
                      <td className="px-3.5 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-ink-primary">{row.scopeName}</span>
                          {row.costCenter ? (
                            <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono-tabular text-[10px] text-ink-muted">
                              {row.costCenter}
                            </span>
                          ) : null}
                          {clickable ? (
                            <ChevronRight className="h-3.5 w-3.5 text-ink-muted" />
                          ) : null}
                        </div>
                        {row.subtitle ? (
                          <p className="truncate font-mono-tabular text-[11px] text-ink-muted">
                            {row.subtitle}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary whitespace-nowrap">
                        <div>{row.requestCount.toLocaleString('en-US')}</div>
                        {row.downgradedCount > 0 || row.blockedCount > 0 ? (
                          <div className="text-[10px] text-status-downgraded">
                            {row.downgradedCount > 0 ? `${row.downgradedCount} dg ` : ''}
                            {row.blockedCount > 0 ? `${row.blockedCount} blk` : ''}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <div className="text-ink-primary">{formatTokens(row.uncachedInputTokens)}</div>
                        <div className="text-[10.5px] text-ink-muted">
                          {formatCurrency(row.inputCostUsd, 4)}
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <div className="text-status-healthy">
                          {formatTokens(row.cachedInputTokens)} ({row.cacheHitRatePct.toFixed(0)}%)
                        </div>
                        <div className="text-[10.5px] text-ink-muted">
                          {formatCurrency(row.cachedInputCostUsd, 4)}
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <div className="text-ink-primary">{formatTokens(row.outputTokens)}</div>
                        <div className="text-[10.5px] text-ink-muted">
                          {formatCurrency(row.outputCostUsd, 4)}
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <div className="text-ink-primary">{formatTokens(row.thinkingTokens)}</div>
                        <div className="text-[10.5px] text-ink-muted">
                          {formatCurrency(row.thinkingCostUsd, 4)}
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink-primary whitespace-nowrap">
                        <div>{formatCurrency(row.totalUsd, 4)}</div>
                        {row.cacheSavingsUsd > 0 ? (
                          <div className="text-[10px] font-normal text-status-healthy">
                            saved {formatCurrency(row.cacheSavingsUsd, 4)}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3">
                        {row.effectiveLimitUsd !== null && row.utilizationPct !== null ? (
                          <div className="space-y-1">
                            <div className="flex justify-between font-mono-tabular text-[10.5px]">
                              <span className="text-ink-muted">
                                {formatCurrency(row.effectiveLimitUsd, 0)} cap
                              </span>
                              <span className="font-semibold text-ink-secondary">
                                {formatPercent(row.utilizationPct)}
                              </span>
                            </div>
                            <BudgetBar utilizationPct={row.utilizationPct} compact />
                          </div>
                        ) : (
                          <span className="text-ink-muted">—</span>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-[11px] text-ink-secondary whitespace-nowrap">
                        {row.tpmLimit || row.rpmLimit ? (
                          <div>
                            {row.tpmLimit ? `${formatTokens(row.tpmLimit)} TPM` : ''}
                            {row.tpmLimit && row.rpmLimit ? ' · ' : ''}
                            {row.rpmLimit ? `${row.rpmLimit} RPM` : ''}
                          </div>
                        ) : (
                          <span className="text-ink-muted">Unlimited</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Per-Model Separated Input / Cache / Output / Thinking Pricing Table */}
      <section className="ledger-surface overflow-hidden" data-testid="analytics-model-table">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Model Pricing Attribution (Input · Cached · Output · Thinking)
            </h2>
            <p className="text-xs text-ink-muted">
              Exact per-token-type spend for <strong className="text-ink-primary">{scope.scopeName}</strong>{' '}
              ({RANGE_OPTIONS.find((r) => r.id === range)?.label})
            </p>
          </div>
          <span className="font-mono-tabular text-xs text-ink-muted">
            {analytics.byModel.length} active model{analytics.byModel.length === 1 ? '' : 's'}
          </span>
        </div>

        {analytics.byModel.length === 0 ? (
          <EmptyState
            title="No model inference usage in this filter"
            description="Adjust the scope, provider, or time range to view model token attribution."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Model / Tier</th>
                  <th className="ledger-th text-right">Reqs</th>
                  <th className="ledger-th text-right">Uncached Input (tok / $)</th>
                  <th className="ledger-th text-right">Cached Input (tok / $)</th>
                  <th className="ledger-th text-right">Output (tok / $)</th>
                  <th className="ledger-th text-right">Thinking (tok / $)</th>
                  <th className="ledger-th text-right">Cache Saved</th>
                  <th className="ledger-th text-right">Total USD</th>
                  <th className="ledger-th w-28">Share</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {analytics.byModel.map((m) => (
                  <tr key={m.modelId} className="transition-colors hover:bg-surface-hover">
                    <td className="px-3.5 py-3">
                      <p className="font-semibold text-ink-primary">{m.displayName}</p>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <StatusTag
                          label={m.isFirstParty ? '1P' : '3P'}
                          tone={m.isFirstParty ? 'healthy' : 'cobalt'}
                          mono
                        />
                        <span>{formatProviderLabel(m.provider)}</span>
                        <span>·</span>
                        <span>{formatTierLabel(m.tier)}</span>
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary">
                      {m.requestCount.toLocaleString('en-US')}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                      <div className="text-ink-primary">{formatTokens(m.uncachedInputTokens)}</div>
                      <div className="text-[10.5px] text-ink-muted">
                        {formatCurrency(m.inputCostUsd, 4)}
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                      <div className="text-status-healthy">
                        {formatTokens(m.cachedInputTokens)} ({m.cacheHitRatePct.toFixed(0)}%)
                      </div>
                      <div className="text-[10.5px] text-ink-muted">
                        {formatCurrency(m.cachedInputCostUsd, 4)}
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                      <div className="text-ink-primary">{formatTokens(m.outputTokens)}</div>
                      <div className="text-[10.5px] text-ink-muted">
                        {formatCurrency(m.outputCostUsd, 4)}
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                      <div className="text-ink-primary">{formatTokens(m.thinkingTokens)}</div>
                      <div className="text-[10.5px] text-ink-muted">
                        {formatCurrency(m.thinkingCostUsd, 4)}
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-status-healthy whitespace-nowrap">
                      {formatCurrency(m.cacheSavingsUsd, 4)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink-primary whitespace-nowrap">
                      {formatCurrency(m.totalUsd, 4)}
                    </td>
                    <td className="px-3.5 py-3">
                      <div className="flex items-center gap-1.5">
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                          <div
                            style={{ width: `${Math.min(100, m.sharePct)}%` }}
                            className={`h-full rounded-full hatch ${
                              m.isFirstParty ? 'bg-blue-4' : 'bg-blue-5'
                            }`}
                          />
                        </div>
                        <span className="w-9 text-right font-mono-tabular text-[10.5px] text-muted">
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

      {/* Bottom Two-Column: Client Surface Mix + LiteLLM OSS Native Telemetry Cross-Check */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="ledger-surface p-5">
          <h3 className="text-[13.5px] font-semibold text-ink-primary">
            Usage by Client Surface (CLI / IDE / API)
          </h3>
          <p className="mt-0.5 text-xs text-ink-muted">
            Parsed from incoming gateway User-Agent and X-AGY-Client-Surface headers.
          </p>
          {analytics.bySurface.length === 0 ? (
            <p className="mt-4 text-xs text-ink-muted">No requests recorded in this range.</p>
          ) : (
            <div className="mt-3 divide-y divide-border">
              {analytics.bySurface.map((s) => (
                <div
                  key={s.clientSurface}
                  className="flex items-center justify-between gap-3 py-2.5 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span className="rounded border border-border bg-surface-subtle px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink-primary">
                      {s.clientSurface}
                    </span>
                    <span className="font-mono-tabular text-[11px] text-ink-muted">
                      {s.requestCount.toLocaleString('en-US')} reqs · {formatTokens(s.totalTokens)}{' '}
                      tok
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-mono-tabular">
                    <span className="font-semibold text-ink-primary">
                      {formatCurrency(s.totalUsd, 4)}
                    </span>
                    <span className="text-[11px] text-ink-muted">({s.sharePct.toFixed(0)}%)</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="ledger-surface p-5" data-testid="analytics-litellm-native">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <SparklesIcon size={16} className="text-plot" />
              <h3 className="text-[13.5px] font-semibold text-ink">
                LiteLLM OSS Native Engine Telemetry
              </h3>
            </div>
            <StatusTag
              label={litellmNative.connected ? 'CONNECTED' : 'LOCAL MODE'}
              tone={litellmNative.connected ? 'healthy' : 'neutral'}
              mono
            />
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
            LiteLLM OSS natively enforces Team &amp; Key Redis rate limits (TPM/RPM/Concurrency) and
            records daily activity via <code className="font-mono-tabular">/team/list</code> and{' '}
            <code className="font-mono-tabular">/user/daily/activity/aggregated</code>. BigQuery
            Plane A adds Org/BU cost centers, Thinking token separation, and 90% auto-downgrade ROI.
          </p>

          <div className="mt-3 grid grid-cols-2 gap-3 rounded-lg border border-border bg-surface-subtle/50 p-3 font-mono-tabular text-xs">
            <div>
              <span className="block text-[10.5px] text-ink-muted uppercase">Synced LiteLLM Teams</span>
              <span className="mt-0.5 block font-semibold text-ink-primary">
                {litellmNative.syncedTeamsCount}
              </span>
            </div>
            <div>
              <span className="block text-[10.5px] text-ink-muted uppercase">LiteLLM Native Spend</span>
              <span className="mt-0.5 block font-semibold text-ink-primary">
                {litellmNative.litellmSpendUsd !== null
                  ? formatCurrency(litellmNative.litellmSpendUsd, 4)
                  : capabilities?.liveGatewayConnected
                    ? 'Org-level only'
                    : 'Local SQLite'}
              </span>
            </div>
            <div>
              <span className="block text-[10.5px] text-ink-muted uppercase">
                LiteLLM Prompt / Completion
              </span>
              <span className="mt-0.5 block font-semibold text-ink-primary">
                {litellmNative.litellmPromptTokens !== null
                  ? `${formatTokens(litellmNative.litellmPromptTokens)} / ${formatTokens(litellmNative.litellmCompletionTokens ?? 0)}`
                  : '—'}
              </span>
            </div>
            <div>
              <span className="block text-[10.5px] text-ink-muted uppercase">
                LiteLLM Cache Read / Saved
              </span>
              <span className="mt-0.5 block font-semibold text-status-healthy">
                {litellmNative.litellmCacheReadTokens !== null
                  ? `${formatTokens(litellmNative.litellmCacheReadTokens)} (${formatCurrency(litellmNative.litellmCacheSavingsUsd ?? 0, 4)})`
                  : '—'}
              </span>
            </div>
          </div>
          <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-muted">
            <ArrowRightIcon size={13} className="shrink-0 text-plot" />
            <span>
              Edit Team or User policies in Budget Hierarchy to push TPM/RPM/Concurrency directly to
              LiteLLM.
            </span>
          </div>
        </section>
      </div>

      {/* Pocket Studio Floating Replay Pill */}
      <button
        type="button"
        id="analytics-replay-sketch"
        data-testid="analytics-replay-sketch"
        onClick={() => {
          setIsReplay(true);
          setPlotRun((r) => r + 1);
        }}
        title="Replay blue-pencil sketch reveal"
        className="fixed right-5 bottom-5 z-40 flex h-10 items-center gap-2 rounded-full bg-ink pr-5 pl-4 text-[13.5px] font-medium text-paper shadow-[var(--shadow-floating)] transition-transform hover:bg-ink/90 active:scale-95"
      >
        <RotateCcwIcon size={15} />
        Replay
      </button>
    </div>
  );
}
