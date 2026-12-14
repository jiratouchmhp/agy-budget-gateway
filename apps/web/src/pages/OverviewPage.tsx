import { useCallback, useEffect, useState } from 'react';
import type { OpsCapabilities, OverviewStats, UserRole } from '@agy/shared';
import {
  Check,
  Database,
  ShieldAlert,
  TrendingDown,
  X,
} from 'lucide-react';
import { acknowledgeBudgetAlert, decideTopUp, getOverview } from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import {
  ArrowRightIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
} from '../components/icons/ShadcnIcons';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PlotReveal, usePlotFigure, usePlotPhase } from '../components/plot-reveal';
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

function InfoBadge({ tip }: { tip: string }) {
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

function OrgSpendKpiTile({ kpis }: { kpis: OverviewStats['kpis'] }) {
  const sketch = usePlotPhase() === 'sketch';
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Org Monthly Spend</span>
          <InfoBadge tip="Settled organization spend this billing cycle vs. configured ceiling" />
        </h3>
        <span
          data-plot="change"
          className={`rounded-md px-1.5 py-0.5 font-mono-tabular text-[12px] leading-4 font-semibold ${
            kpis.orgUtilizationPct >= 100
              ? 'bg-status-blocked-bg text-status-blocked'
              : kpis.orgUtilizationPct >= 90
                ? 'bg-status-downgraded-bg text-status-downgraded'
                : kpis.orgUtilizationPct >= 70
                  ? 'bg-status-alert-bg text-status-alert'
                  : 'bg-positive-soft text-positive'
          }`}
        >
          {figure(formatPercent(kpis.orgUtilizationPct))}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span
          data-plot="metric"
          className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
        >
          {figure(formatCurrency(kpis.monthlySpendUsd, 2))}
        </span>
        <span data-plot="" className="font-mono-tabular text-[12.5px] text-muted">
          / {figure(formatCurrency(kpis.orgMonthlyLimitUsd, 0))}
        </span>
      </div>
      <div className="mt-4" data-plot="bar">
        <BudgetBar utilizationPct={sketch ? 45 : kpis.orgUtilizationPct} compact />
      </div>
    </article>
  );
}

function EnforcementKpiTile({
  kpis,
  onInspect,
}: {
  kpis: OverviewStats['kpis'];
  onInspect: () => void;
}) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Active Enforcement</span>
          <InfoBadge tip="Scopes currently routed to Gemini 4 Hydrogen (90%) or hard-stopped (100%)" />
        </h3>
        <button
          type="button"
          id="kpi-view-enforcement"
          onClick={onInspect}
          className="text-[12px] font-medium text-plot hover:underline"
        >
          Inspect
        </button>
      </div>
      <div className="mt-4 flex items-baseline gap-6">
        <div className="flex items-baseline gap-1.5">
          <span
            data-plot="metric"
            className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-status-downgraded"
          >
            {figure(String(kpis.activeDowngradesCount))}
          </span>
          <span data-plot="" className="text-[12.5px] text-mid">
            Downgraded
          </span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span
            data-plot="metric"
            className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-status-blocked"
          >
            {figure(String(kpis.activeBlocksCount))}
          </span>
          <span data-plot="" className="text-[12.5px] text-mid">
            Blocked
          </span>
        </div>
      </div>
      <p data-plot="" className="mt-4 text-[12.5px] text-muted">
        90% Hydrogen fallback · 100% HTTP 429
      </p>
    </article>
  );
}

function CacheSavingsKpiTile({ kpis }: { kpis: OverviewStats['kpis'] }) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Prompt Cache Savings</span>
          <InfoBadge tip="Estimated cost avoided through Vertex AI & Anthropic prompt caching" />
        </h3>
        <span data-plot="change" className="pocket-chip-positive">
          <TrendingDown className="h-3 w-3" strokeWidth={2} />
          {figure(`${formatPercent(kpis.cacheHitRatePct)} hit`)}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-2">
        <span
          data-plot="metric"
          className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
        >
          {figure(formatCurrency(kpis.cacheSavingsUsd, 2))}
        </span>
        <span data-plot="" className="text-[12.5px] text-muted">
          saved MTD
        </span>
      </div>
      <p data-plot="" className="mt-4 font-mono-tabular text-[12.5px] text-mid">
        {figure(
          `${kpis.totalRequestsMonth.toLocaleString('en-US')} settled request${
            kpis.totalRequestsMonth === 1 ? '' : 's'
          }`,
        )}
      </p>
    </article>
  );
}

function BillingReconKpiTile({
  kpis,
  billingNotConfigured,
  onOpenOps,
}: {
  kpis: OverviewStats['kpis'];
  billingNotConfigured: boolean;
  onOpenOps: () => void;
}) {
  const figure = usePlotFigure();
  return (
    <article
      data-plot-frame
      data-testid="kpi-billing-recon"
      className="ledger-surface flex h-full flex-col justify-between p-6"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[14.5px] leading-5 font-semibold text-ink">
          <span data-plot="title">Cloud Billing Recon</span>
          <InfoBadge tip="Gateway real-time micro-USD estimates vs. BigQuery GCP net billing export" />
        </h3>
        {billingNotConfigured ? (
          <button
            type="button"
            id="kpi-billing-not-configured-pill"
            data-testid="kpi-billing-not-configured-pill"
            title="Attach BigQuery Cloud Billing Export in Operations & Guardrails"
            onClick={onOpenOps}
            className="group inline-flex items-center gap-1 rounded-md border border-line bg-well px-1.5 py-0.5 text-[11px] font-medium leading-4 text-mid transition-colors hover:border-plot hover:bg-accent-subtle hover:text-plot"
          >
            <span>Unlinked</span>
            <ArrowRightIcon size={11} />
          </button>
        ) : (
          <ReconciliationStatusTag status={kpis.reconciliationStatus} />
        )}
      </div>
      {billingNotConfigured ? (
        <>
          <div className="mt-4 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-muted">
              —
            </span>
            <span data-plot="" className="text-[12.5px] text-muted">
              export unlinked
            </span>
          </div>
          <p className="mt-4 text-[12.5px] text-mid">
            Attach table in{' '}
            <button
              type="button"
              onClick={onOpenOps}
              className="font-medium text-plot hover:underline"
            >
              Ops &amp; Guardrails
            </button>
          </p>
        </>
      ) : (
        <>
          <div className="mt-4 flex items-baseline gap-2">
            <span
              data-plot="metric"
              className="font-mono-tabular text-[28px] leading-9 font-bold tracking-[-0.02em] text-ink"
            >
              {figure(
                `${kpis.reconciliationDriftPct >= 0 ? '+' : ''}${kpis.reconciliationDriftPct.toFixed(2)}%`,
              )}
            </span>
            <span data-plot="" className="text-[12.5px] text-muted">
              vs. GCP
            </span>
          </div>
          <p data-plot="" className="mt-4 text-[12.5px] text-mid">
            BigQuery daily cross-check (±2.0%)
          </p>
        </>
      )}
    </article>
  );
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
  const [plotRun, setPlotRun] = useState(1);
  const [isReplay, setIsReplay] = useState(false);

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
            <ArrowRightIcon size={14} />
          </button>
          {consoleEnabled ? (
            <button
              type="button"
              id="overview-open-simulator"
              onClick={() => onNavigate('simulator')}
              className="ledger-btn-secondary"
            >
              {isLiveGateway ? 'Open Live LLM Console' : 'Test Live Gateway'}
              <ArrowRightIcon size={14} />
            </button>
          ) : null}
          <button
            type="button"
            id="overview-refresh-btn"
            onClick={() => void loadOverview(true)}
            disabled={refreshing}
            className="ledger-btn-secondary"
          >
            <RefreshCwIcon size={14} spinning={refreshing} />
            Refresh
          </button>
        </div>
      </div>

      {/* Zero-Traffic Production Bootstrap Callout */}
      {isZeroTrafficStart ? (
        <section
          data-testid="overview-zero-spend-callout"
          className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/60 px-5 py-4"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent-border bg-card text-plot">
              <SparklesIcon size={16} />
            </span>
            <div>
              <p className="text-[13.5px] font-semibold text-ink">
                Environment ready — $0.00 settled spend recorded for {data.billingMonth}
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-mid">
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
                <SparklesIcon size={14} />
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
                <ArrowRightIcon size={14} />
              </button>
            ) : null}
            {onOpenPortal ? (
              <button
                type="button"
                id="overview-open-portal"
                onClick={onOpenPortal}
                className="ledger-btn-secondary text-xs"
              >
                <KeyRoundIcon size={14} className="text-plot" />
                Mint Personal Key in Dev Portal
              </button>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Pocket Studio 4-Tile Executive FinOps KPI Row with Blue-Pencil PlotReveal */}
      <section
        aria-label="Key FinOps Metrics"
        className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"
      >
        <PlotReveal
          key={`ov-kpi-1-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 180 : 0}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <OrgSpendKpiTile kpis={kpis} />
        </PlotReveal>

        <PlotReveal
          key={`ov-kpi-2-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 480 : 75}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <EnforcementKpiTile
            kpis={kpis}
            onInspect={() => onNavigate('hierarchy', { hierarchyStatusFilter: 'downgraded' })}
          />
        </PlotReveal>

        <PlotReveal
          key={`ov-kpi-3-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 780 : 150}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <CacheSavingsKpiTile kpis={kpis} />
        </PlotReveal>

        <PlotReveal
          key={`ov-kpi-4-${plotRun}`}
          morph
          ready={!loading}
          delay={isReplay ? 1080 : 225}
          tempo={isReplay ? 1.15 : 0.68}
          className="h-full"
        >
          <BillingReconKpiTile
            kpis={kpis}
            billingNotConfigured={billingNotConfigured}
            onOpenOps={() => onNavigate('ops')}
          />
        </PlotReveal>
      </section>

      {/* 14-Day Stacked 1P Gemini vs 3P Claude/OpenAI Spend Chart */}
      <PlotReveal
        key={`ov-trend-${plotRun}`}
        ready={!loading}
        delay={isReplay ? 80 : 120}
        tempo={isReplay ? 1.05 : 0.65}
      >
        <section data-plot-frame className="ledger-surface p-6">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
            <div>
              <h2 className="flex items-center gap-1.5 text-[16px] leading-6 font-semibold text-ink">
                <span data-plot="title">14-Day Inference Spend — 1P Gemini vs. 3P Model Garden</span>
                <InfoBadge tip="Daily settled gateway spend across first-party Gemini and third-party partner models" />
              </h2>
              <p data-plot="" className="mt-1 text-[13px] text-mid">
                Daily settled gateway spend across first-party Google Vertex models and third-party
                partner models.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <div className="flex items-center gap-1.5" data-plot="">
                <span className="size-2 rounded-full bg-blue-4" />
                <span className="text-mid">1P Gemini</span>
                <span className="font-mono-tabular font-semibold text-ink">
                  {formatCurrency(total1p14d, 0)}
                </span>
              </div>
              <div className="flex items-center gap-1.5" data-plot="">
                <span className="size-2 rounded-full bg-blue-5" />
                <span className="text-mid">3P Claude/OpenAI</span>
                <span className="font-mono-tabular font-semibold text-ink">
                  {formatCurrency(total3p14d, 0)}
                </span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-mid">
                <input
                  id="toggle-cache-series"
                  type="checkbox"
                  checked={showCacheOverlay}
                  onChange={(e) => setShowCacheOverlay(e.target.checked)}
                  className="h-3.5 w-3.5 accent-plot"
                />
                <span className="size-2 rounded-full bg-previous" />
                <span>Cache Savings</span>
              </label>
              <span
                data-plot=""
                className="hidden border-l border-line pl-4 font-mono-tabular font-semibold text-ink sm:inline"
              >
                14d Total {formatCurrency(totalSpend14d, 2)}
              </span>
            </div>
          </div>

          <div className="mt-4" data-plot="trend" data-plot-kind="box">
            <SpendAreaChart data={data.dailySeries} showCacheOverlay={showCacheOverlay} />
          </div>
        </section>
      </PlotReveal>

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
                              <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                                <div
                                  style={{ width: `${Math.min(100, row.sharePct)}%` }}
                                  className={`h-full rounded-full hatch ${
                                    row.isFirstParty ? 'bg-blue-4' : 'bg-blue-5'
                                  }`}
                                />
                              </div>
                              <span className="w-10 text-right font-mono-tabular text-[11px] text-muted">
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
                    className="group inline-flex items-center gap-1 rounded-md border border-line bg-well px-2 py-0.5 text-[11px] font-medium text-mid transition-colors hover:border-plot hover:bg-accent-subtle hover:text-plot"
                  >
                    <span>Export Not Configured</span>
                    <ArrowRightIcon size={12} />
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
                    <ArrowRightIcon size={14} />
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

      {/* Pocket Studio Floating Replay Pill */}
      <button
        type="button"
        id="overview-replay-sketch"
        data-testid="overview-replay-sketch"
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
