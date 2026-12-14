import { useCallback, useEffect, useState } from 'react';
import type {
  OpsCapabilities,
  OverviewStats,
  ScopeType,
  TelemetrySourceId,
  UsageTimeRange,
  UserRole,
} from '@agy/shared';
import { Calendar, Check, X } from 'lucide-react';
import { acknowledgeBudgetAlert, decideTopUp, getOverview } from '../api/client';
import {
  AdoptionFunnelTile,
  CostMixTile,
  HourlyDemandTile,
  SpendDistributionTile,
  SpendTrendHeroPanel,
} from '../components/charts/ExecutiveCharts';
import {
  ActivityHeatmapPanel,
  LiveVelocityCard,
  SourceHealthStrip,
  TokenAnatomyHeroCard,
} from '../components/charts/TokenMonitorWidgets';
import { ArrowRightIcon, RefreshCwIcon } from '../components/icons/ShadcnIcons';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import {
  BudgetDecisionTag,
  ReconciliationStatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDateTime,
  formatPercent,
  formatScopeLabel,
  formatTokens,
} from '../utils/format';

type OverviewLens = 'executive' | 'team_lead' | 'ai_coe';

const RANGE_CHOICES: Array<{ id: UsageTimeRange; label: string }> = [
  { id: '7d', label: 'Last 7 days' },
  { id: '14d', label: 'Last 14 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: 'mtd', label: 'Month to date' },
];

interface OverviewPageProps {
  capabilities?: OpsCapabilities | null;
  approverEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  onNavigate: (
    section: 'usage' | 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      gatewayTab?: 'models' | 'console' | 'ops';
      accessTab?: 'identity' | 'audit';
      auditPlane?: 'finops' | 'soc' | 'alerts';
      scopeType?: ScopeType;
      scopeId?: string;
    },
  ) => void;
  onOpenPortal?: () => void;
  onOpenOnboarding?: () => void;
  onPendingTopupsChange?: (count: number) => void;
}

export function OverviewPage({
  approverEmail,
  userRole = null,
  userTeamId = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  onNavigate,
  onOpenOnboarding,
  onPendingTopupsChange,
}: OverviewPageProps) {
  const { pushToast } = useToast();
  const canManageOps = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canQuickDecide =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';

  const defaultLens: OverviewLens =
    userRole === 'team_manager'
      ? 'team_lead'
      : userRole === 'finops_viewer'
        ? 'ai_coe'
        : 'executive';

  const [lens, setLens] = useState<OverviewLens>(defaultLens);
  const [range, setRange] = useState<UsageTimeRange>('14d');
  const [source, setSource] = useState<TelemetrySourceId>('all');
  const [data, setData] = useState<OverviewStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);

  const loadOverview = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await getOverview({ range, source });
        setData(res);
        onPendingTopupsChange?.(res.kpis.pendingTopupsCount);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load overview metrics');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [range, source, onPendingTopupsChange],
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
          decision === 'approved' ? 'Approved from Overview' : 'Rejected from Overview',
      });
      pushToast({
        variant: decision === 'approved' ? 'success' : 'info',
        title: decision === 'approved' ? 'Top-up approved' : 'Top-up rejected',
        description:
          decision === 'approved'
            ? 'Temporary headroom synced across gateway nodes.'
            : 'Existing budget ceiling remains active.',
      });
      await loadOverview(true);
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
    return <LoadingLedger rows={4} />;
  }

  if (error && !data) {
    return <ErrorBanner message={error} onRetry={() => void loadOverview(false)} />;
  }

  if (!data) return null;

  const { kpis } = data;
  const totalWindowSpendUsd = data.dailySeries.reduce((s, d) => s + d.totalUsd, 0);
  const adoptionFunnel = data.adoptionFunnel ?? [
    { id: 'provisioned', label: 'Provisioned', count: 0, sharePct: 100 },
    { id: 'active', label: 'Active', count: 0, sharePct: 0 },
    { id: 'cached', label: 'Cache-Hit', count: 0, sharePct: 0 },
    { id: 'guardrailed', label: 'Guardrailed', count: 0, sharePct: 0 },
  ];
  const spendDistribution = data.userSpendDistribution ?? [];
  const hourlySeries = data.hourlySeries ?? [];
  const topBus = data.topBusinessUnits ?? [];
  const topTeams = data.topTeams ?? [];
  const topUsers = data.topUsers ?? [];
  const surfaces = data.surfaceBreakdown ?? [];
  const tokenMix = data.tokenMixSummary;
  const activeUsersCount = adoptionFunnel[1]?.count ?? 0;
  const billingNotConfigured = kpis.reconciliationStatus === 'NOT_CONFIGURED';

  return (
    <div className="space-y-5" data-testid="overview-page">
      {/* Pocket Studio Minimalist Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            Overview
          </h1>

          {/* Role Perspective Switcher: Executive / Team Lead / AI CoE */}
          <div
            role="tablist"
            aria-label="Dashboard perspective"
            className="inline-flex rounded-lg bg-well p-0.5 text-[13px]"
          >
            {(
              [
                ['executive', 'Executive'],
                ['team_lead', 'Team Lead'],
                ['ai_coe', 'AI CoE'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                id={`lens-${id}`}
                role="tab"
                aria-selected={lens === id}
                onClick={() => setLens(id)}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  lens === id
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isOrgAdmin && !onboardingCompleted && onOpenOnboarding ? (
            <button
              type="button"
              id="overview-resume-onboarding"
              onClick={onOpenOnboarding}
              className="ledger-btn-primary h-9 text-[13px]"
            >
              Finish setup
            </button>
          ) : null}

          <label className="relative flex h-9 items-center gap-2 rounded-lg border border-line bg-card px-3 text-[13px] font-medium text-mid transition-colors hover:border-border-strong">
            <Calendar className="size-3.5 text-muted" strokeWidth={1.75} />
            <select
              id="overview-range-select"
              aria-label="Date range"
              value={range}
              onChange={(e) => setRange(e.target.value as UsageTimeRange)}
              className="cursor-pointer appearance-none bg-transparent pr-1 text-[13px] font-medium text-ink focus:outline-none"
            >
              {RANGE_CHOICES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            id="overview-refresh-btn"
            onClick={() => void loadOverview(true)}
            disabled={refreshing}
            aria-label="Refresh overview"
            className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
          >
            <RefreshCwIcon size={15} spinning={refreshing} />
          </button>
        </div>
      </div>

      {/* 3-Source Vertex AI PAYG Telemetry Switcher */}
      <SourceHealthStrip
        activeSource={source}
        onSelectSource={setSource}
        sourceHealth={data.sourceHealth}
        customVsLitellmDriftPct={data.customVsLitellmDriftPct}
      />

      {/* Band 1: Token Monitor Hero (2/3 Token Anatomy + 1/3 Live Velocity) */}
      <section
        aria-label="Antigravity token consumption and velocity"
        className="grid grid-cols-1 gap-4 lg:grid-cols-3"
      >
        <div className="lg:col-span-2">
          <TokenAnatomyHeroCard
            tokenMix={tokenMix}
            totalRequests={data.dailySeries.reduce((s, d) => s + d.requestCount, 0)}
            activeUsersCount={activeUsersCount}
            activeSource={source}
            sourceHealth={data.sourceHealth}
            engagement={data.engagement}
            rangeLabel={RANGE_CHOICES.find((c) => c.id === range)?.label ?? range}
          />
        </div>
        <LiveVelocityCard velocity={data.velocity} />
      </section>

      {/* Band 2: Full-Width Smooth SVG Trend Hero */}
      <SpendTrendHeroPanel
        dailySeries={data.dailySeries}
        previousDailySeries={data.previousPeriod?.dailySeries}
        previousSpendUsd={data.previousPeriod?.spendUsd}
        previousRequests={data.previousPeriod?.requestCount}
        previousCacheSavingsUsd={data.previousPeriod?.cacheSavingsUsd}
        subtitle={`Cycle ${data.billingMonth} · ${formatPercent(kpis.orgUtilizationPct)} of ${formatCurrency(kpis.orgMonthlyLimitUsd, 0)} ceiling`}
      />

      {/* Band 3: 4 Signature Pocket Studio Executive Visual Graph Tiles */}
      <section
        aria-label="Executive visual summary"
        className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"
      >
        <AdoptionFunnelTile
          stages={adoptionFunnel}
          previousActiveUsers={data.previousPeriod?.activeUsers}
          onInspectPeople={() => onNavigate('budgets', { budgetsTab: 'people' })}
        />

        <CostMixTile
          models={data.modelBreakdown}
          businessUnits={topBus}
          tokenMix={tokenMix}
          totalSpendUsd={totalWindowSpendUsd}
          previousSpendUsd={data.previousPeriod?.spendUsd}
          onSelectBu={(buId) => onNavigate('usage', { scopeType: 'bu', scopeId: buId })}
        />

        <SpendDistributionTile
          buckets={spendDistribution}
          medianSpendUsd={data.medianSpendPerActiveUserUsd ?? 0}
          activeUsersCount={activeUsersCount}
          onSelectBucket={() => onNavigate('budgets', { budgetsTab: 'people' })}
        />

        <HourlyDemandTile hourlySeries={hourlySeries} />
      </section>

      {/* Band 4: Rolling 90-Day Activity Heatmap + 6-Stat Engagement + Auth Path Split */}
      <ActivityHeatmapPanel
        days={data.activityHeatmap}
        engagement={data.engagement}
        velocity={data.velocity}
        cacheHitRatePct={tokenMix?.cacheHitRatePct ?? kpis.cacheHitRatePct}
        authMethodBreakdown={data.authMethodBreakdown}
      />

      {/* Row 3: Role-Tailored Summary Cards (Executive / Team Lead / AI CoE) */}
      {lens === 'executive' ? (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Top Business Units */}
          <div className="ledger-surface flex flex-col p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Business unit pacing</h2>
              <button
                type="button"
                onClick={() => onNavigate('budgets', { budgetsTab: 'structure' })}
                className="inline-flex items-center gap-1 text-[12.5px] font-medium text-plot hover:underline"
              >
                All units
                <ArrowRightIcon size={13} />
              </button>
            </div>
            <div className="mt-4 space-y-3.5">
              {topBus.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-muted">No business units configured</p>
              ) : (
                topBus.slice(0, 5).map((bu) => (
                  <button
                    key={bu.scopeId}
                    type="button"
                    onClick={() => onNavigate('usage', { scopeType: 'bu', scopeId: bu.scopeId })}
                    className="block w-full text-left group"
                  >
                    <div className="flex items-baseline justify-between gap-2 text-[13px]">
                      <span className="truncate font-medium text-ink group-hover:text-plot">
                        {bu.name}
                      </span>
                      <span className="shrink-0 font-mono-tabular text-[12px] text-mid">
                        {formatCurrency(bu.spendUsd, 0)} / {formatCurrency(bu.effectiveLimitUsd, 0)}
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-well">
                      <div
                        style={{ width: `${Math.min(100, Math.max(bu.utilizationPct > 0 ? 3 : 0, bu.utilizationPct))}%` }}
                        className={cn(
                          'h-full rounded-full hatch',
                          bu.status === 'blocked'
                            ? 'bg-status-blocked'
                            : bu.status === 'downgraded'
                              ? 'bg-status-downgraded'
                              : bu.status === 'alert'
                                ? 'bg-status-alert'
                                : 'bg-blue-4',
                        )}
                      />
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>

          {/* Cloud Billing Reconciliation & Cache Health */}
          <div className="ledger-surface flex flex-col justify-between p-6" data-testid="kpi-billing-recon">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-[15.5px] font-semibold text-ink">Billing &amp; cache health</h2>
                {billingNotConfigured ? (
                  <button
                    type="button"
                    id="kpi-billing-not-configured-pill"
                    data-testid="kpi-billing-not-configured-pill"
                    onClick={() => onNavigate('gateway', { gatewayTab: 'ops' })}
                    className="rounded-md bg-well px-2 py-0.5 text-[11.5px] font-medium text-mid hover:text-plot"
                  >
                    Link export →
                  </button>
                ) : (
                  <ReconciliationStatusTag status={kpis.reconciliationStatus} />
                )}
              </div>

              <div className="mt-5 grid grid-cols-2 gap-4">
                <div className="rounded-xl border border-line bg-paper p-3.5">
                  <span className="text-[11.5px] font-medium text-muted">Cache saved MTD</span>
                  <p className="mt-1 font-mono-tabular text-[22px] leading-7 font-bold text-ink">
                    {formatCurrency(kpis.cacheSavingsUsd, 2)}
                  </p>
                  <span className="mt-1 inline-block rounded bg-positive-soft px-1.5 py-0.5 text-[11px] font-semibold text-positive tabular-nums">
                    {formatPercent(kpis.cacheHitRatePct)} hit rate
                  </span>
                </div>
                <div className="rounded-xl border border-line bg-paper p-3.5">
                  <span className="text-[11.5px] font-medium text-muted">GCP variance</span>
                  <p className="mt-1 font-mono-tabular text-[22px] leading-7 font-bold text-ink">
                    {billingNotConfigured
                      ? '—'
                      : `${kpis.reconciliationDriftPct >= 0 ? '+' : ''}${kpis.reconciliationDriftPct.toFixed(2)}%`}
                  </p>
                  <span className="mt-1 block text-[11px] text-muted">
                    {billingNotConfigured ? 'BigQuery export unlinked' : 'Daily check (±2.0%)'}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-line pt-3.5 text-[12.5px] text-mid">
              <span>
                {kpis.activeDowngradesCount} downgraded · {kpis.activeBlocksCount} blocked
              </span>
              <button
                type="button"
                onClick={() => onNavigate('usage')}
                className="font-medium text-plot hover:underline"
              >
                Open FinOps →
              </button>
            </div>
          </div>

          {/* Actionable Approvals Queue */}
          <div className="ledger-surface flex flex-col p-6" data-testid="overview-pending-topups">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">
                Pending approvals{' '}
                {data.pendingTopups.length > 0 ? (
                  <span className="ml-1 text-[13px] font-medium text-muted tabular-nums">
                    {data.pendingTopups.length}
                  </span>
                ) : null}
              </h2>
              <button
                type="button"
                id="overview-all-topups-btn"
                onClick={() => onNavigate('budgets', { budgetsTab: 'approvals' })}
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                View all
              </button>
            </div>

            {data.pendingTopups.length === 0 ? (
              <div className="my-auto py-8 text-center">
                <p className="text-[13.5px] font-medium text-ink">Queue clear</p>
                <p className="mt-1 text-[12.5px] text-muted">
                  No top-up requests waiting for review.
                </p>
              </div>
            ) : (
              <div className="mt-4 divide-y divide-line">
                {data.pendingTopups.slice(0, 3).map((req) => (
                  <div key={req.requestId} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-semibold text-ink">
                          {req.scopeName}
                        </p>
                        <p className="truncate text-[11.5px] text-muted">
                          {req.requesterName} · {formatScopeLabel(req.scopeType)}
                        </p>
                      </div>
                      <span className="shrink-0 font-mono-tabular text-[12.5px] font-semibold text-plot">
                        +{formatCurrency(req.requestedUsd, 0)} · {req.durationDays}d
                      </span>
                    </div>
                    {canQuickDecide &&
                    (canManageOps ||
                      (req.scopeType === 'team' && Boolean(userTeamId) && req.scopeId === userTeamId)) ? (
                      <div className="mt-2.5 flex items-center gap-2">
                        <button
                          type="button"
                          id={`overview-approve-${req.requestId}`}
                          disabled={decidingId === req.requestId}
                          onClick={() => void handleQuickDecision(req.requestId, 'approved')}
                          className="ledger-btn-primary flex-1 py-1 text-[12px]"
                        >
                          <Check className="size-3.5" strokeWidth={2} />
                          Approve
                        </button>
                        <button
                          type="button"
                          id={`overview-reject-${req.requestId}`}
                          disabled={decidingId === req.requestId}
                          onClick={() => void handleQuickDecision(req.requestId, 'rejected')}
                          className="ledger-btn-secondary py-1 text-[12px]"
                        >
                          <X className="size-3.5" strokeWidth={2} />
                          Reject
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      ) : lens === 'team_lead' ? (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Top Teams */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Team pacing</h2>
              <button
                type="button"
                onClick={() => onNavigate('budgets', { budgetsTab: 'structure' })}
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                Manage
              </button>
            </div>
            <div className="mt-4 space-y-3.5">
              {topTeams.slice(0, 6).map((tm) => (
                <button
                  key={tm.scopeId}
                  type="button"
                  onClick={() => onNavigate('usage', { scopeType: 'team', scopeId: tm.scopeId })}
                  className="block w-full text-left group"
                >
                  <div className="flex items-baseline justify-between gap-2 text-[13px]">
                    <span className="truncate font-medium text-ink group-hover:text-plot">
                      {tm.name}
                    </span>
                    <span className="shrink-0 font-mono-tabular text-[12px] text-mid">
                      {formatCurrency(tm.spendUsd, 0)} / {formatCurrency(tm.effectiveLimitUsd, 0)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-well">
                    <div
                      style={{ width: `${Math.min(100, Math.max(tm.utilizationPct > 0 ? 3 : 0, tm.utilizationPct))}%` }}
                      className="h-full rounded-full bg-blue-4 hatch"
                    />
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Top Active Engineers */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Top engineers</h2>
              <button
                type="button"
                onClick={() => onNavigate('budgets', { budgetsTab: 'people' })}
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                All people
              </button>
            </div>
            <div className="mt-4 divide-y divide-line">
              {topUsers.slice(0, 6).map((u) => (
                <button
                  key={u.scopeId}
                  type="button"
                  onClick={() => onNavigate('usage', { scopeType: 'user', scopeId: u.scopeId })}
                  className="flex w-full items-center justify-between gap-3 py-2.5 text-left first:pt-0 last:pb-0 hover:text-plot"
                >
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-ink">{u.name}</p>
                    <p className="truncate text-[11.5px] text-muted">{u.subtitle}</p>
                  </div>
                  <div className="shrink-0 text-right font-mono-tabular">
                    <p className="text-[13px] font-semibold text-ink">
                      {formatCurrency(u.spendUsd, 2)}
                    </p>
                    <p className="text-[11px] text-muted">{formatPercent(u.utilizationPct)}</p>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Recent Enforcement Alerts */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Threshold alerts</h2>
              <button
                type="button"
                onClick={() =>
                  onNavigate('access', { accessTab: 'audit', auditPlane: 'alerts' })
                }
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                All alerts
              </button>
            </div>
            {data.recentAlerts.length === 0 ? (
              <p className="py-10 text-center text-[13px] text-muted">No recent guardrail alerts</p>
            ) : (
              <ul className="mt-4 divide-y divide-line">
                {data.recentAlerts.slice(0, 5).map((alert) => (
                  <li key={alert.alertId} className="py-2.5 first:pt-0 last:pb-0 text-[12.5px]">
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
                    <div className="mt-1 flex items-center justify-between text-[11.5px] text-muted">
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
        </section>
      ) : (
        /* AI CoE Lens */
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Prompt Cache Hit-Rate by Model */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Model cache efficiency</h2>
              <button
                type="button"
                onClick={() => onNavigate('gateway', { gatewayTab: 'models' })}
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                Catalog
              </button>
            </div>
            <div className="mt-4 space-y-3.5">
              {data.modelBreakdown.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-muted">No model telemetry yet</p>
              ) : (
                data.modelBreakdown.slice(0, 5).map((m) => {
                  const cachePct =
                    m.inputTokens > 0 ? Math.round((m.cachedTokens / m.inputTokens) * 100) : 0;
                  return (
                    <div key={m.modelId}>
                      <div className="flex items-baseline justify-between gap-2 text-[13px]">
                        <span className="truncate font-medium text-ink">{m.displayName}</span>
                        <span className="shrink-0 font-mono-tabular text-[12px] text-mid">
                          {cachePct}% cached · {formatCurrency(m.spendUsd, 2)}
                        </span>
                      </div>
                      <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-well">
                        <div
                          style={{ width: `${Math.min(100, Math.max(cachePct > 0 ? 4 : 0, cachePct))}%` }}
                          className="h-full rounded-full bg-blue-4 hatch"
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 4-Way Token Economics */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">4-way token economics</h2>
              <button
                type="button"
                onClick={() => onNavigate('usage')}
                className="text-[12.5px] font-medium text-plot hover:underline"
              >
                Explore
              </button>
            </div>
            {tokenMix ? (
              <div className="mt-4 space-y-3">
                {[
                  { label: 'Uncached Input', tok: tokenMix.uncachedInputTokens, usd: tokenMix.inputCostUsd, dot: 'bg-blue-5' },
                  { label: 'Output', tok: tokenMix.outputTokens, usd: tokenMix.outputCostUsd, dot: 'bg-blue-4' },
                  { label: 'Thinking', tok: tokenMix.thinkingTokens, usd: tokenMix.thinkingCostUsd, dot: 'bg-blue-3' },
                  { label: 'Cached Input', tok: tokenMix.cachedInputTokens, usd: tokenMix.cachedInputCostUsd, dot: 'bg-blue-2' },
                ].map((r) => (
                  <div key={r.label} className="flex items-center justify-between text-[13px]">
                    <span className="flex items-center gap-2 text-mid">
                      <span className={cn('size-2.5 rounded-[3px]', r.dot)} />
                      {r.label}
                    </span>
                    <span className="font-mono-tabular text-ink">
                      {formatCurrency(r.usd, 3)}{' '}
                      <span className="text-[11.5px] text-muted">({formatTokens(r.tok)})</span>
                    </span>
                  </div>
                ))}
                <div className="flex items-center justify-between border-t border-line pt-3 text-[12.5px]">
                  <span className="text-mid">Total optimization ROI</span>
                  <span className="rounded-md bg-positive-soft px-2 py-0.5 font-mono-tabular font-semibold text-positive">
                    +{formatCurrency(tokenMix.cacheSavingsUsd + tokenMix.downgradeSavingsUsd, 2)}
                  </span>
                </div>
              </div>
            ) : (
              <p className="py-8 text-center text-[13px] text-muted">No token telemetry yet</p>
            )}
          </div>

          {/* Client Surface Adoption */}
          <div className="ledger-surface p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-[15.5px] font-semibold text-ink">Client surfaces</h2>
              <span className="font-mono-tabular text-[12px] text-muted">
                {surfaces.length} active
              </span>
            </div>
            <div className="mt-4 space-y-3">
              {surfaces.length === 0 ? (
                <p className="py-6 text-center text-[13px] text-muted">No surface telemetry yet</p>
              ) : (
                surfaces.slice(0, 5).map((s, idx) => (
                  <div key={s.clientSurface} className="space-y-1">
                    <div className="flex items-baseline justify-between text-[13px]">
                      <span className="font-medium text-ink">{s.clientSurface}</span>
                      <span className="font-mono-tabular text-[12px] text-mid">
                        {s.requestCount.toLocaleString('en-US')} reqs · {s.sharePct.toFixed(0)}%
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                      <div
                        style={{ width: `${Math.min(100, Math.max(s.sharePct > 0 ? 4 : 0, s.sharePct))}%` }}
                        className={cn(
                          'h-full rounded-full hatch',
                          idx === 0 ? 'bg-blue-5' : idx === 1 ? 'bg-blue-4' : 'bg-blue-3',
                        )}
                      />
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
