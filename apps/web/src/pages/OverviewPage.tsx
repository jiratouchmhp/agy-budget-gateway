import { useCallback, useEffect, useState } from 'react';
import type { OpsCapabilities, OverviewStats, UserRole } from '@agy/shared';
import {
  ArrowRight,
  Check,
  Database,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  TrendingDown,
  X,
} from 'lucide-react';
import { acknowledgeBudgetAlert, decideTopUp, getOverview } from '../api/client';
import { AnimatedNumber } from '../components/AnimatedNumber';
import { BudgetBar } from '../components/BudgetBar';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { SpendAreaChart } from '../components/SpendAreaChart';
import {
  BudgetDecisionTag,
  ReconciliationStatusTag,
  StatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatDateTime,
  formatPercent,
  formatProviderLabel,
  formatRelativeTime,
  formatScopeLabel,
  formatTierLabel,
  formatTokens,
} from '../utils/format';

interface OverviewPageProps {
  capabilities?: OpsCapabilities | null;
  approverEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  onNavigate: (
    workspace: 'analytics' | 'hierarchy' | 'topups' | 'simulator' | 'audit' | 'ops',
    opts?: {
      hierarchyStatusFilter?: 'alert' | 'downgraded' | 'blocked';
      auditPlane?: 'finops' | 'soc' | 'alerts';
    },
  ) => void;
  onOpenPortal?: () => void;
  onOpenOnboarding?: () => void;
  onPendingTopupsChange?: (count: number) => void;
}

export function OverviewPage({
  capabilities,
  approverEmail,
  userRole = null,
  userTeamId = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  onNavigate,
  onOpenPortal,
  onOpenOnboarding,
  onPendingTopupsChange,
}: OverviewPageProps) {
  const canManageOps = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canQuickDecide =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';
  const { pushToast } = useToast();
  const [data, setData] = useState<OverviewStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCacheOverlay, setShowCacheOverlay] = useState(true);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await getOverview();
        setData(res);
        onPendingTopupsChange?.(res.kpis.pendingTopupsCount);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load overview metrics');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onPendingTopupsChange],
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  async function handleQuickDecision(requestId: string, decision: 'approved' | 'rejected') {
    setDecidingId(requestId);
    try {
      await decideTopUp(requestId, {
        decision,
        ...(approverEmail ? { approverEmail } : {}),
        decisionNote:
          decision === 'approved'
            ? 'Quick-approved from Overview ledger'
            : 'Rejected from Overview ledger',
      });
      pushToast({
        variant: decision === 'approved' ? 'success' : 'info',
        title: decision === 'approved' ? 'Top-up approved & synced' : 'Top-up request rejected',
        description:
          decision === 'approved'
            ? 'Temporary headroom is immediately active across gateway nodes.'
            : 'Requester notified; existing ceiling remains unchanged.',
      });
      await loadOverview(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Decision failed',
        description: err instanceof Error ? err.message : 'Unable to process top-up decision',
      });
    } finally {
      setDecidingId(null);
    }
  }

  async function handleQuickAckAlert(alertId: string) {
    setAckingAlertId(alertId);
    try {
      await acknowledgeBudgetAlert(alertId);
      pushToast({
        variant: 'success',
        title: 'Alert acknowledged',
        description: 'Recorded across SQL ledger and live Gateway Redis alert store.',
      });
      await loadOverview(true);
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

  if (loading && !data) {
    return <LoadingLedger rows={5} />;
  }

  if (error && !data) {
    return <ErrorBanner message={error} onRetry={() => void loadOverview(false)} />;
  }

  if (!data) return null;

  const { kpis } = data;
  const totalSpend14d = data.dailySeries.reduce((acc, d) => acc + d.totalUsd, 0);
  const total1p14d = data.dailySeries.reduce((acc, d) => acc + d.firstPartyUsd, 0);
  const total3p14d = data.dailySeries.reduce((acc, d) => acc + d.thirdPartyUsd, 0);
  const isLiveGateway = capabilities?.liveGatewayConnected === true;
  const consoleEnabled = isLiveGateway || capabilities?.enableGatewaySimulator !== false;
  const billingNotConfigured = kpis.reconciliationStatus === 'NOT_CONFIGURED';
  const isZeroTrafficStart = kpis.monthlySpendUsd === 0 && kpis.totalRequestsMonth === 0;

  return (
    <div className="space-y-6" data-testid="overview-page">
      {/* Inline Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
          <span>
            Billing Cycle:{' '}
            <strong className="font-mono-tabular font-semibold text-ink-primary">
              {data.billingMonth}
            </strong>
          </span>
          <span className="text-border-strong">·</span>
          <span>Updated {formatRelativeTime(data.generatedAt)}</span>
          {isLiveGateway ? <StatusTag label="Live Gateway" tone="healthy" mono /> : null}
          {capabilities?.telemetrySource === 'bigquery' ? (
            <StatusTag label="Live BigQuery" tone="healthy" mono />
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            id="overview-open-analytics"
            onClick={() => onNavigate('analytics')}
            className="ledger-btn-secondary"
          >
            Token &amp; Cost Analytics
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
          {consoleEnabled ? (
            <button
              type="button"
              id="overview-open-simulator"
              onClick={() => onNavigate('simulator')}
              className="ledger-btn-secondary"
            >
              {isLiveGateway ? 'Open Live LLM Console' : 'Test Live Gateway'}
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : null}
          <button
            type="button"
            id="overview-refresh-btn"
            onClick={() => void loadOverview(true)}
            disabled={refreshing}
            className="ledger-btn-secondary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Zero-Traffic Production Bootstrap Callout */}
      {isZeroTrafficStart ? (
        <section
          data-testid="overview-zero-spend-callout"
          className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/45 px-5 py-4"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-accent-border bg-surface text-accent">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <p className="text-[13.5px] font-semibold text-ink-primary">
                Environment ready — $0.00 settled spend recorded for {data.billingMonth}
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-ink-secondary">
                Live spend, Gemini 4 vs. 3P attribution, and prompt cache savings populate
                automatically as soon as your first request flows through the Gateway.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isOrgAdmin && !onboardingCompleted && onOpenOnboarding ? (
              <button
                type="button"
                id="overview-resume-onboarding"
                onClick={onOpenOnboarding}
                className="ledger-btn-primary text-xs"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Finish 4-Step Setup
              </button>
            ) : null}
            {isLiveGateway ? (
              <button
                type="button"
                id="overview-zero-live-console"
                onClick={() => onNavigate('simulator')}
                className="ledger-btn-primary text-xs"
              >
                Run First Live LLM Call
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : null}
            {onOpenPortal ? (
              <button
                type="button"
                id="overview-open-portal"
                onClick={onOpenPortal}
                className="ledger-btn-secondary text-xs"
              >
                <KeyRound className="h-3.5 w-3.5 text-accent" />
                Mint Personal Key in Dev Portal
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Unified Horizontal Financial KPI Strip */}
      <section
        aria-label="Key FinOps Metrics"
        className="ledger-surface grid grid-cols-1 overflow-hidden md:grid-cols-2 xl:grid-cols-4"
      >
        {/* KPI 1: Org Monthly Spend vs Ceiling */}
        <div className="flex flex-col justify-between border-b border-border p-5 md:border-r xl:border-b-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              Org Monthly Spend
            </span>
            <span className="font-mono-tabular text-xs font-semibold text-ink-secondary">
              {formatPercent(kpis.orgUtilizationPct)}
            </span>
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <AnimatedNumber
              value={kpis.monthlySpendUsd}
              format="currency"
              className="text-2xl font-semibold tracking-tight text-ink-primary"
            />
            <span className="font-mono-tabular text-xs text-ink-muted">
              / {formatCurrency(kpis.orgMonthlyLimitUsd, 0)}
            </span>
          </div>
          <div className="mt-3.5">
            <BudgetBar utilizationPct={kpis.orgUtilizationPct} compact />
          </div>
        </div>

        {/* KPI 2: Active Downgrades & Hard Stops */}
        <div className="flex flex-col justify-between border-b border-border p-5 xl:border-r xl:border-b-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              Active Enforcement
            </span>
            <button
              type="button"
              id="kpi-view-enforcement"
              onClick={() => onNavigate('hierarchy', { hierarchyStatusFilter: 'downgraded' })}
              className="text-[11px] font-medium text-accent hover:underline"
            >
              Inspect
            </button>
          </div>
          <div className="mt-2.5 flex items-baseline gap-5">
            <div>
              <AnimatedNumber
                value={kpis.activeDowngradesCount}
                format="integer"
                className="text-2xl font-semibold tracking-tight text-status-downgraded"
              />
              <span className="ml-1.5 text-xs text-ink-secondary">Downgraded</span>
            </div>
            <div>
              <AnimatedNumber
                value={kpis.activeBlocksCount}
                format="integer"
                className="text-2xl font-semibold tracking-tight text-status-blocked"
              />
              <span className="ml-1.5 text-xs text-ink-secondary">Blocked</span>
            </div>
          </div>
          <p className="mt-3 text-[11.5px] text-ink-muted">
            90% Hydrogen fallback · 100% HTTP 429
          </p>
        </div>

        {/* KPI 3: Prompt Cache Savings */}
        <div className="flex flex-col justify-between border-b border-border p-5 md:border-r md:border-b-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              Prompt Cache Savings
            </span>
            <span className="inline-flex items-center gap-1 font-mono-tabular text-xs font-medium text-status-healthy">
              <TrendingDown className="h-3.5 w-3.5" />
              {formatPercent(kpis.cacheHitRatePct)} hit
            </span>
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <AnimatedNumber
              value={kpis.cacheSavingsUsd}
              format="currency"
              className="text-2xl font-semibold tracking-tight text-ink-primary"
            />
            <span className="text-xs text-ink-muted">saved MTD</span>
          </div>
          <p className="mt-3 font-mono-tabular text-[11.5px] text-ink-muted">
            {kpis.totalRequestsMonth.toLocaleString('en-US')} settled request
            {kpis.totalRequestsMonth === 1 ? '' : 's'}
          </p>
        </div>

        {/* KPI 4: Daily Billing Reconciliation */}
        <div className="flex flex-col justify-between p-5" data-testid="kpi-billing-recon">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              Cloud Billing Recon
            </span>
            {billingNotConfigured ? (
              <button
                type="button"
                id="kpi-billing-not-configured-pill"
                data-testid="kpi-billing-not-configured-pill"
                title="Attach BigQuery Cloud Billing Export in Operations & Guardrails"
                onClick={() => onNavigate('ops')}
                className="group inline-flex items-center gap-1 rounded border border-border bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium leading-4 text-ink-secondary transition-colors hover:border-accent hover:bg-accent-subtle hover:text-accent"
              >
                <span>Export Not Configured</span>
                <ArrowRight className="h-2.5 w-2.5 transition-transform group-hover:translate-x-0.5" />
              </button>
            ) : (
              <ReconciliationStatusTag status={kpis.reconciliationStatus} />
            )}
          </div>
          {billingNotConfigured ? (
            <>
              <div className="mt-2.5 flex items-baseline gap-2">
                <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink-muted">
                  —
                </span>
                <span className="text-xs text-ink-muted">billing export unlinked</span>
              </div>
              <p className="mt-3 text-[11.5px] text-ink-muted">
                Attach export table in{' '}
                <button
                  type="button"
                  onClick={() => onNavigate('ops')}
                  className="font-medium text-accent hover:underline"
                >
                  Operations &amp; Guardrails
                </button>
              </p>
            </>
          ) : (
            <>
              <div className="mt-2.5 flex items-baseline gap-2">
                <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink-primary">
                  {kpis.reconciliationDriftPct >= 0 ? '+' : ''}
                  {kpis.reconciliationDriftPct.toFixed(2)}%
                </span>
                <span className="text-xs text-ink-muted">variance vs. GCP</span>
              </div>
              <p className="mt-3 text-[11.5px] text-ink-muted">
                BigQuery daily ledger cross-check (threshold ±2.0%)
              </p>
            </>
          )}
        </div>
      </section>

      {/* 14-Day Stacked 1P Gemini vs 3P Claude/OpenAI Spend Chart */}
      <section className="ledger-surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h2 className="text-[15px] font-semibold text-ink-primary">
              14-Day Inference Spend — 1P Gemini vs. 3P Model Garden
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Daily settled gateway spend across first-party Google Vertex models and third-party
              partner models.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#0F766E]" />
              <span className="text-ink-secondary">1P Gemini</span>
              <span className="font-mono-tabular font-semibold text-ink-primary">
                {formatCurrency(total1p14d, 0)}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#2563EB]" />
              <span className="text-ink-secondary">3P Claude/OpenAI</span>
              <span className="font-mono-tabular font-semibold text-ink-primary">
                {formatCurrency(total3p14d, 0)}
              </span>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-secondary">
              <input
                id="toggle-cache-series"
                type="checkbox"
                checked={showCacheOverlay}
                onChange={(e) => setShowCacheOverlay(e.target.checked)}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span className="h-2.5 w-2.5 rounded-xs bg-[#A8A29E]" />
              <span>Cache Savings</span>
            </label>
            <span className="hidden border-l border-border pl-4 font-mono-tabular font-semibold text-ink-primary sm:inline">
              14d Total {formatCurrency(totalSpend14d, 2)}
            </span>
          </div>
        </div>

        <div className="mt-4">
          <SpendAreaChart data={data.dailySeries} showCacheOverlay={showCacheOverlay} />
        </div>
      </section>

      {/* Lower Two-Column Ledger: Model Mix & Recon on Left, Approvals & Alerts on Right */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="space-y-6 xl:col-span-8">
          {/* Model Spend & Cache Efficiency Table */}
          <section className="ledger-surface overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <div>
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Model Spend &amp; Prompt Cache Efficiency
                </h2>
                <p className="text-xs text-ink-muted">
                  Cost attribution by Model Garden endpoint for {data.billingMonth}
                </p>
              </div>
              <span className="font-mono-tabular text-xs text-ink-muted">
                {data.modelBreakdown.length} active models
              </span>
            </div>

            {data.modelBreakdown.length === 0 ? (
              <EmptyState
                title="No settled model usage yet"
                description={
                  consoleEnabled
                    ? `Send a request in the ${isLiveGateway ? 'Live LLM Console' : 'Live Simulator'} or via Antigravity CLI to see real-time per-model attribution.`
                    : 'Mint a personal virtual key in the Developer Portal and run a prompt with agy to see live per-model attribution.'
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th">Model</th>
                      <th className="ledger-th">Provider / Tier</th>
                      <th className="ledger-th text-right">Requests</th>
                      <th className="ledger-th text-right">Input / Cache</th>
                      <th className="ledger-th text-right">Spend (USD)</th>
                      <th className="ledger-th w-32">Share</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.modelBreakdown.map((row) => {
                      const cachePct =
                        row.inputTokens > 0 ? (row.cachedTokens / row.inputTokens) * 100 : 0;
                      return (
                        <tr
                          key={row.modelId}
                          className="transition-colors hover:bg-surface-hover"
                        >
                          <td className="px-3.5 py-3">
                            <p className="font-medium text-ink-primary">{row.displayName}</p>
                            <p className="font-mono-tabular text-[11px] text-ink-muted">
                              {row.modelId}
                            </p>
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="flex items-center gap-1.5">
                              <StatusTag
                                label={row.isFirstParty ? '1P' : '3P'}
                                tone={row.isFirstParty ? 'healthy' : 'cobalt'}
                                mono
                              />
                              <span className="text-ink-secondary">
                                {formatProviderLabel(row.provider)}
                              </span>
                              <span className="text-border-strong">·</span>
                              <span className="text-ink-muted">{formatTierLabel(row.tier)}</span>
                            </div>
                          </td>
                          <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary">
                            {row.requestCount.toLocaleString('en-US')}
                          </td>
                          <td className="px-3.5 py-3 text-right font-mono-tabular">
                            <span className="text-ink-primary">{formatTokens(row.inputTokens)}</span>
                            <span className="ml-1.5 text-[11px] text-status-healthy">
                              ({cachePct.toFixed(0)}% cached)
                            </span>
                          </td>
                          <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink-primary">
                            {formatCurrency(row.spendUsd, 2)}
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="flex items-center gap-2">
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-subtle">
                                <div
                                  style={{ width: `${Math.min(100, row.sharePct)}%` }}
                                  className={`h-full rounded-full ${
                                    row.isFirstParty ? 'bg-[#0F766E]' : 'bg-[#2563EB]'
                                  }`}
                                />
                              </div>
                              <span className="w-10 text-right font-mono-tabular text-[11px] text-ink-muted">
                                {row.sharePct.toFixed(1)}%
                              </span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Daily Cloud Billing Reconciliation Ledger */}
          <section className="ledger-surface overflow-hidden" data-testid="overview-billing-recon-section">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
              <div>
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Daily Cloud Billing Reconciliation
                </h2>
                <p className="text-xs text-ink-muted">
                  Gateway real-time micro-USD estimates vs. Cloud Billing BigQuery net export
                </p>
              </div>
              {billingNotConfigured ? (
                canManageOps ? (
                  <button
                    type="button"
                    onClick={() => onNavigate('ops')}
                    className="group inline-flex items-center gap-1 rounded border border-border bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:border-accent hover:bg-accent-subtle hover:text-accent"
                  >
                    <span>Export Not Configured</span>
                    <ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
                  </button>
                ) : (
                  <StatusTag label="Export Not Configured" tone="neutral" />
                )
              ) : (
                <ReconciliationStatusTag status={kpis.reconciliationStatus} />
              )}
            </div>

            {billingNotConfigured ? (
              <div
                data-testid="overview-billing-not-configured"
                className="flex flex-col items-start justify-between gap-4 px-5 py-6 sm:flex-row sm:items-center"
              >
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-subtle text-ink-secondary">
                    <Database className="h-4 w-4" />
                  </span>
                  <div>
                    <p className="text-xs font-semibold text-ink-primary">
                      Cloud Billing BigQuery Export Not Configured
                    </p>
                    <p className="mt-1 max-w-xl text-xs leading-relaxed text-ink-secondary">
                      No BigQuery billing export table is linked yet. Link your{' '}
                      <code className="font-mono-tabular">gcp_billing_export_v1_*</code> table in
                      Operations &amp; Guardrails (or Step 2 of the Setup Wizard) to compare real
                      GCP net billing against gateway estimates.
                    </p>
                  </div>
                </div>
                {canManageOps ? (
                  <button
                    type="button"
                    onClick={() => onNavigate('ops')}
                    className="ledger-btn-secondary shrink-0 text-xs"
                  >
                    Configure in Ops &amp; Guardrails
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th">Usage Date</th>
                      <th className="ledger-th text-right">Gateway Est.</th>
                      <th className="ledger-th text-right">GCP Billed Net</th>
                      <th className="ledger-th text-right">Variance</th>
                      <th className="ledger-th text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {data.reconciliationRows.slice(0, 6).map((row) => (
                      <tr key={row.usageDate} className="hover:bg-surface-hover">
                        <td className="px-3.5 py-2.5 font-mono-tabular font-medium text-ink-primary">
                          {row.usageDate}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono-tabular text-ink-secondary">
                          {formatCurrency(row.gatewayEstimatedUsd, 2)}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono-tabular text-ink-primary">
                          {row.gcpBilledNetUsd !== null ? formatCurrency(row.gcpBilledNetUsd, 2) : '—'}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-mono-tabular text-ink-secondary">
                          {row.variancePct !== null
                            ? `${row.variancePct >= 0 ? '+' : ''}${row.variancePct.toFixed(2)}%`
                            : 'Awaiting export'}
                        </td>
                        <td className="px-3.5 py-2.5 text-right">
                          <ReconciliationStatusTag status={row.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>

        {/* Right Column: Actionable Top-Ups + Budget Alerts */}
        <div className="space-y-6 xl:col-span-4">
          {/* Actionable Pending Top-Ups */}
          <section className="ledger-surface overflow-hidden" data-testid="overview-pending-topups">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <div>
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Pending Top-Up Approvals
                </h2>
                <p className="text-xs text-ink-muted">
                  Approve temporary ceiling overrides immediately
                </p>
              </div>
              <button
                type="button"
                id="overview-all-topups-btn"
                onClick={() => onNavigate('topups')}
                className="text-xs font-medium text-accent hover:underline"
              >
                View all
              </button>
            </div>

            {data.pendingTopups.length === 0 ? (
              <EmptyState
                title="Queue clear"
                description="No pending budget top-up requests require manager review."
              />
            ) : (
              <div className="divide-y divide-border">
                {data.pendingTopups.slice(0, 4).map((req) => (
                  <div key={req.requestId} className="space-y-2.5 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-semibold text-ink-primary">
                          {req.scopeName}
                        </p>
                        <p className="truncate text-[11.5px] text-ink-muted">
                          {req.requesterName} · {formatScopeLabel(req.scopeType)}
                        </p>
                      </div>
                      <span className="shrink-0 font-mono-tabular text-xs font-semibold text-accent">
                        +{formatCurrency(req.requestedUsd, 0)} · {req.durationDays}d
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-ink-secondary">
                      {req.justification}
                    </p>
                    {canQuickDecide &&
                    (canManageOps ||
                      (req.scopeType === 'team' && Boolean(userTeamId) && req.scopeId === userTeamId)) ? (
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          id={`overview-approve-${req.requestId}`}
                          data-testid={`overview-approve-${req.requestId}`}
                          disabled={decidingId === req.requestId}
                          onClick={() => void handleQuickDecision(req.requestId, 'approved')}
                          className="ledger-btn-primary flex-1 py-1.5 text-xs"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Approve
                        </button>
                        <button
                          type="button"
                          id={`overview-reject-${req.requestId}`}
                          disabled={decidingId === req.requestId}
                          onClick={() => void handleQuickDecision(req.requestId, 'rejected')}
                          className="ledger-btn-secondary py-1.5 text-xs"
                        >
                          <X className="h-3.5 w-3.5" />
                          Reject
                        </button>
                      </div>
                    ) : userRole === 'team_manager' ? (
                      <button
                        type="button"
                        onClick={() => onNavigate('topups')}
                        className="text-[11.5px] font-medium text-accent hover:underline"
                      >
                        Review in Top-Up Approvals →
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Recent Budget Alerts Stream */}
          <section className="ledger-surface overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-status-alert" />
                <h2 className="text-[14.5px] font-semibold text-ink-primary">
                  Recent Gateway Alerts
                </h2>
              </div>
              <button
                type="button"
                id="overview-view-audit-btn"
                onClick={() => onNavigate('audit', { auditPlane: 'alerts' })}
                className="text-xs font-medium text-accent hover:underline"
              >
                View all alerts
              </button>
            </div>

            {data.recentAlerts.length === 0 ? (
              <EmptyState
                title="No recent threshold alerts"
                description="Live Gateway 70%, 85%, 90%, and 100% enforcement alerts appear here automatically."
              />
            ) : (
              <ul className="divide-y divide-border">
                {data.recentAlerts.slice(0, 6).map((alert) => (
                  <li key={alert.alertId} className="px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-ink-primary">
                        {alert.scopeName}
                      </span>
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
                    <div className="mt-1 flex items-center justify-between gap-2 font-mono-tabular text-[11px] text-ink-secondary">
                      <span>
                        {formatScopeLabel(alert.scopeType)} · ≥{alert.thresholdPct}% (
                        {alert.actualPct.toFixed(1)}%)
                      </span>
                      <span>
                        {formatCurrency(alert.spendUsd, 0)} / {formatCurrency(alert.effectiveLimitUsd, 0)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                      <span className="truncate font-mono-tabular">{alert.requestedModel}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span>{formatDateTime(alert.eventTs)}</span>
                        {!alert.acknowledged ? (
                          <button
                            type="button"
                            disabled={ackingAlertId === alert.alertId}
                            onClick={() => void handleQuickAckAlert(alert.alertId)}
                            className="inline-flex items-center gap-0.5 rounded border border-border bg-surface px-1.5 py-0.5 text-[10.5px] font-medium text-accent hover:border-accent hover:bg-accent-subtle"
                          >
                            <Check className="h-2.5 w-2.5" />
                            Ack
                          </button>
                        ) : (
                          <span className="text-[10.5px] text-ink-muted">Acked</span>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
