import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BudgetStatus,
  HierarchyTreeResponse,
  OpsCapabilities,
  OverviewStats,
  ScopeType,
  TelemetrySourceId,
  UsageTimeRange,
  UserRole,
} from '@agy/shared';
import { AlertTriangle, Calendar, Check, Clock, ShieldAlert, X } from 'lucide-react';
import { acknowledgeBudgetAlert, decideTopUp, getHierarchy, getOverview } from '../api/client';
import { AsyncScopePicker, type ScopeSelection } from '../components/AsyncScopePicker';
import { BudgetBar } from '../components/BudgetBar';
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
  { id: 'last_month', label: 'Last month' },
];

interface OverviewPageProps {
  capabilities?: OpsCapabilities | null;
  approverEmail?: string | null;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  range?: UsageTimeRange;
  onRangeChange?: (next: UsageTimeRange) => void;
  telemetrySource?: TelemetrySourceId;
  onTelemetrySourceChange?: (next: TelemetrySourceId) => void;
  onNavigate: (
    section: 'usage' | 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      statusFilter?: 'all' | BudgetStatus;
      gatewayTab?: 'models' | 'console' | 'ops';
      accessTab?: 'identity' | 'audit';
      auditPlane?: 'finops' | 'soc' | 'alerts' | 'admin';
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
  range: controlledRange,
  onRangeChange,
  telemetrySource: controlledSource,
  onTelemetrySourceChange,
  onNavigate,
  onOpenOnboarding,
  onPendingTopupsChange,
}: OverviewPageProps) {
  const { pushToast } = useToast();
  const canManageOps = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canQuickDecide =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';
  const isTeamManager = userRole === 'team_manager';

  const defaultLens: OverviewLens =
    userRole === 'team_manager'
      ? 'team_lead'
      : userRole === 'finops_viewer'
        ? 'ai_coe'
        : 'executive';

  const [lens, setLens] = useState<OverviewLens>(defaultLens);
  const [localRange, setLocalRange] = useState<UsageTimeRange>('14d');
  const [localSource, setLocalSource] = useState<TelemetrySourceId>('all');
  const range = controlledRange ?? localRange;
  const source = controlledSource ?? localSource;
  const setRange = (next: UsageTimeRange) => {
    setLocalRange(next);
    onRangeChange?.(next);
  };
  const setSource = (next: TelemetrySourceId) => {
    setLocalSource(next);
    onTelemetrySourceChange?.(next);
  };

  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [scopeSelection, setScopeSelection] = useState<ScopeSelection>({
    scopeType: isTeamManager ? 'team' : 'org',
    scopeId: isTeamManager && userTeamId ? userTeamId : '',
    label: isTeamManager ? 'My Team' : 'Organization',
  });
  const [data, setData] = useState<OverviewStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [ackingAlertId, setAckingAlertId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (isTeamManager) return;
    let active = true;
    getHierarchy({ includeUsers: false })
      .then((h) => {
        if (!active) return;
        setTree(h);
        if (h.organizations[0] && !scopeSelection.scopeId && scopeSelection.scopeType === 'org') {
          setScopeSelection({
            scopeType: 'org',
            scopeId: h.organizations[0].orgId,
            label: h.organizations[0].name,
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTeamManager]);

  const loadOverview = useCallback(
    async (silent = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (silent || data !== null) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await getOverview(
          {
            range,
            source,
            scopeType:
              scopeSelection.scopeType === 'org' ||
              scopeSelection.scopeType === 'bu' ||
              scopeSelection.scopeType === 'team'
                ? scopeSelection.scopeType
                : 'org',
            scopeId: scopeSelection.scopeId || undefined,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(res);
        onPendingTopupsChange?.(res.kpis.pendingTopupsCount);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load overview metrics');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [range, source, scopeSelection.scopeType, scopeSelection.scopeId, onPendingTopupsChange],
  );

  useEffect(() => {
    void loadOverview(false);
    return () => {
      abortRef.current?.abort();
    };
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
  const billingQueryFailed = kpis.reconciliationStatus === 'QUERY_FAILED';
  const effectiveTimezone = data.timezone ?? 'UTC';
  const degradedSources = (data.sourceHealth ?? []).filter((s) => s.status === 'degraded');
  const isOrgWideScope =
    !data.effectiveScope || data.effectiveScope.scopeType === 'org';
  const driftSigned =
    kpis.reconciliationDriftPctSigned ??
    (billingNotConfigured || billingQueryFailed ? null : kpis.reconciliationDriftPct);

  return (
    <div
      className={cn('space-y-5 transition-opacity duration-150', refreshing && 'opacity-75')}
      data-testid="overview-page"
    >
      {/* Pocket Studio Minimalist Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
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

          {!isTeamManager ? (
            <AsyncScopePicker
              tree={tree}
              value={scopeSelection}
              allowedScopeTypes={['org', 'bu', 'team']}
              onChange={(next) => setScopeSelection(next)}
            />
          ) : null}

          {data.effectiveScope?.clamped ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-line bg-well px-2 py-1 text-[11.5px] font-medium text-mid">
              Scoped to {data.effectiveScope.scopeName}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className="hidden items-center gap-1 text-[11.5px] text-muted xl:inline-flex tabular-nums"
            title={`Generated at ${data.generatedAt} · Org reset timezone ${effectiveTimezone}`}
          >
            <Clock className="size-3" strokeWidth={1.75} />
            {effectiveTimezone} · {formatDateTime(data.generatedAt)}
          </span>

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

      {error ? (
        <ErrorBanner
          message={`Showing last loaded snapshot — refresh failed: ${error}`}
          onRetry={() => void loadOverview(true)}
        />
      ) : null}

      {degradedSources.length > 0 ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-4 py-2.5 text-[12.5px] text-status-alert"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" strokeWidth={1.75} />
            <span>
              <strong>Telemetry notice:</strong>{' '}
              {degradedSources.map((s) => `${s.label}: ${s.note}`).join(' · ')}
            </span>
          </span>
          <button
            type="button"
            onClick={() => onNavigate('gateway', { gatewayTab: 'ops' })}
            className="font-medium underline hover:opacity-80"
          >
            Check sources
          </button>
        </div>
      ) : null}

      {/* 3-Source Vertex AI PAYG Telemetry Switcher */}
      <SourceHealthStrip
        activeSource={source}
        onSelectSource={setSource}
        sourceHealth={data.sourceHealth}
        customVsLitellmDriftPct={data.customVsLitellmDriftPct}
      />

      {/* Band 1: Executive FinOps & Guardrail KPI Row */}
      <section
        aria-label="Executive FinOps KPIs"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      >
        <article className="ledger-surface flex flex-col justify-between p-5" data-testid="kpi-mtd-spend">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">MTD spend vs budget</span>
            <span className="font-mono-tabular text-[12px] font-semibold text-ink">
              {formatPercent(kpis.orgUtilizationPct)}
            </span>
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {formatCurrency(kpis.monthlySpendUsd, kpis.monthlySpendUsd < 10 ? 2 : 0)}
            </span>
            <span className="font-mono-tabular text-[12.5px] text-muted">
              / {formatCurrency(kpis.orgMonthlyLimitUsd, 0)}
            </span>
          </div>
          <div className="mt-3 space-y-1.5">
            <BudgetBar utilizationPct={kpis.orgUtilizationPct} compact />
            {data.archivedTeamsSpendUsd && data.archivedTeamsSpendUsd > 0 ? (
              <p className="text-[11px] text-muted tabular-nums">
                Includes {formatCurrency(data.archivedTeamsSpendUsd, 2)} from archived teams
              </p>
            ) : (
              <p className="text-[11px] text-muted tabular-nums">
                Cycle {data.billingMonth} · {kpis.totalRequestsMonth.toLocaleString('en-US')} reqs
              </p>
            )}
          </div>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-5" data-testid="kpi-eom-forecast">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Projected month-end</span>
            {kpis.orgMonthlyLimitUsd > 0 && kpis.projectedMonthEndUsd !== undefined ? (
              <span
                className={cn(
                  'rounded-md px-1.5 py-0.5 font-mono-tabular text-[11.5px] font-semibold',
                  kpis.projectedMonthEndUsd >= kpis.orgMonthlyLimitUsd
                    ? 'bg-status-blocked-bg text-status-blocked'
                    : kpis.projectedMonthEndUsd >= kpis.orgMonthlyLimitUsd * 0.9
                      ? 'bg-status-downgraded-bg text-status-downgraded'
                      : 'bg-positive-soft text-positive',
                )}
              >
                {Math.round((kpis.projectedMonthEndUsd / kpis.orgMonthlyLimitUsd) * 100)}% of cap
              </span>
            ) : null}
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {formatCurrency(kpis.projectedMonthEndUsd ?? kpis.monthlySpendUsd, 0)}
            </span>
            <span className="text-[12px] text-muted">est. EOM</span>
          </div>
          <div className="mt-3 text-[11.5px] text-mid tabular-nums">
            {kpis.projectedHardStopDate ? (
              <span className="font-medium text-status-blocked">
                Hard stop projected {kpis.projectedHardStopDate}
              </span>
            ) : kpis.projectedDowngradeDate ? (
              <span className="font-medium text-status-downgraded">
                90% downgrade projected {kpis.projectedDowngradeDate}
              </span>
            ) : (
              <span>Pacing within monthly ceiling</span>
            )}
          </div>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-5" data-testid="kpi-guardrails">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Guardrail status</span>
            <ShieldAlert className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'blocked' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                kpis.activeBlocksCount > 0
                  ? 'border-status-blocked-border bg-status-blocked-bg text-status-blocked hover:opacity-90'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{kpis.activeBlocksCount}</span>
              <span className="font-medium">Blocked</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'downgraded' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                kpis.activeDowngradesCount > 0
                  ? 'border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded hover:opacity-90'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{kpis.activeDowngradesCount}</span>
              <span className="font-medium">Downgraded</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onNavigate('budgets', { budgetsTab: 'people', statusFilter: 'alert' })
              }
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-semibold transition-colors tabular-nums',
                (kpis.nearCapCount ?? 0) > 0
                  ? 'border-status-alert-border bg-status-alert-bg text-status-alert hover:opacity-90'
                  : 'border-line bg-paper text-mid hover:bg-well',
              )}
            >
              <span>{kpis.nearCapCount ?? 0}</span>
              <span className="font-medium">Near-cap</span>
            </button>
          </div>
          <p className="mt-3 text-[11.5px] text-muted">
            Click any badge to filter impacted engineers
          </p>
        </article>

        <article className="ledger-surface flex flex-col justify-between p-5" data-testid="kpi-pending-approvals">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Pending approvals</span>
            <button
              type="button"
              onClick={() => onNavigate('budgets', { budgetsTab: 'approvals' })}
              className="text-[12px] font-medium text-plot hover:underline"
            >
              Review →
            </button>
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
              {kpis.pendingTopupsCount}
            </span>
            <span className="text-[12px] text-muted">
              top-up request{kpis.pendingTopupsCount === 1 ? '' : 's'}
            </span>
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            Cache saved {formatCurrency(kpis.cacheSavingsUsd, 2)} ({formatPercent(kpis.cacheHitRatePct)} hit)
          </p>
        </article>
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

        <HourlyDemandTile hourlySeries={hourlySeries} timezone={effectiveTimezone} />
      </section>

      {/* Deep Token Telemetry & 90-Day Heatmap: Featured prominently in AI CoE lens */}
      {lens === 'ai_coe' ? (
        <>
          <section
            aria-label="Antigravity token consumption and generation speed"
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

          <ActivityHeatmapPanel
            days={data.activityHeatmap}
            engagement={data.engagement}
            velocity={data.velocity}
            cacheHitRatePct={tokenMix?.cacheHitRatePct ?? kpis.cacheHitRatePct}
            authMethodBreakdown={data.authMethodBreakdown}
            timezone={effectiveTimezone}
          />
        </>
      ) : null}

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

          {/* Cloud Billing Reconciliation & Cache Health (Org-wide only) */}
          {isOrgWideScope ? (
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

                {billingQueryFailed && kpis.reconciliationError ? (
                  <p className="mt-3 rounded-lg border border-status-blocked-border bg-status-blocked-bg/50 px-3 py-2 text-[11.5px] text-status-blocked">
                    BigQuery reconciliation query failed: {kpis.reconciliationError}
                  </p>
                ) : null}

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
                      {driftSigned === null
                        ? '—'
                        : `${driftSigned >= 0 ? '+' : ''}${driftSigned.toFixed(2)}%`}
                    </p>
                    <span className="mt-1 block text-[11px] text-muted">
                      {billingNotConfigured
                        ? 'BigQuery export unlinked'
                        : billingQueryFailed
                          ? 'Check BQ IAM / table'
                          : 'Daily check (±2.0%)'}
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
          ) : (
            <div className="ledger-surface flex flex-col justify-between p-6">
              <div>
                <h2 className="text-[15.5px] font-semibold text-ink">Scoped efficiency</h2>
                <p className="mt-1 text-[12px] text-muted">
                  GCP Cloud Billing export reconciliation applies org-wide; showing scoped prompt cache economics.
                </p>
                <div className="mt-5 rounded-xl border border-line bg-paper p-4">
                  <span className="text-[11.5px] font-medium text-muted">Cache saved MTD</span>
                  <p className="mt-1 font-mono-tabular text-[24px] leading-8 font-bold text-ink">
                    {formatCurrency(kpis.cacheSavingsUsd, 2)}
                  </p>
                  <span className="mt-1 inline-block rounded bg-positive-soft px-1.5 py-0.5 text-[11px] font-semibold text-positive tabular-nums">
                    {formatPercent(kpis.cacheHitRatePct)} hit rate
                  </span>
                </div>
              </div>
              <div className="mt-5 flex items-center justify-between border-t border-line pt-3.5 text-[12.5px] text-mid">
                <span>{data.effectiveScope?.scopeName}</span>
                <button
                  type="button"
                  onClick={() =>
                    onNavigate('usage', {
                      scopeType: data.effectiveScope?.scopeType,
                      scopeId: data.effectiveScope?.scopeId,
                    })
                  }
                  className="font-medium text-plot hover:underline"
                >
                  Inspect usage →
                </button>
              </div>
            </div>
          )}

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
                    {(req.canDecide ??
                      (canQuickDecide &&
                        (canManageOps ||
                          (req.scopeType === 'team' &&
                            Boolean(userTeamId) &&
                            req.scopeId === userTeamId)))) ? (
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
