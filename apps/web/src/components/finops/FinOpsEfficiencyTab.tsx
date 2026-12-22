import { useCallback, useEffect, useState } from 'react';
import type {
  DisplayCurrency,
  FinOpsAnomaly,
  FinOpsAnomalyStatus,
  FinOpsEfficiencyResponse,
  FinOpsRecommendation,
  ScopeType,
} from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Brain,
  Database,
  Flame,
  Gauge,
  Layers,
  RefreshCw,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { listFinOpsAnomalies, updateFinOpsAnomalyStatus } from '../../api/client';
import { cn } from '../../utils/cn';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatPercent,
  formatScopeLabel,
  formatShortDate,
  formatTokens,
  formatUsdSubtitle,
} from '../../utils/format';
import {
  ModelEfficiencyMatrixChart,
  ParetoConcentrationCard,
  UnitEconomicsTrendPanel,
} from '../charts/FinOpsCharts';
import { EmptyState } from '../PageState';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';

interface FinOpsEfficiencyTabProps {
  data: FinOpsEfficiencyResponse;
  canEditPolicy: boolean;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onJumpToSimulator: () => void;
  onOpenScopePolicy: (scopeType: ScopeType, scopeId: string) => void;
  onNavigate: (
    section: 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: 'structure' | 'people' | 'approvals';
      accessTab?: 'identity' | 'keys' | 'audit';
      auditPlane?: 'finops' | 'soc' | 'alerts' | 'admin';
    },
  ) => void;
}

const NO_DATA_HINT = 'Shows once people send requests.';
const ANOMALIES_PER_PAGE = 10;

/** When the money was spent. The check can run a day later, so its own time would mislead. */
function describeSpendTime(anomaly: FinOpsAnomaly): string {
  if (anomaly.anomalyType === 'daily_spike') {
    try {
      const { date } = JSON.parse(anomaly.detailJson ?? '{}') as { date?: unknown };
      if (typeof date === 'string') return formatShortDate(date);
    } catch {
      // A row without a day still has the time of the check.
    }
  }
  return formatDateTime(anomaly.detectedAt);
}

/** Takes the place of a rate or average when there was nothing to measure. */
function NoDataValue() {
  return (
    <span className="text-[18px] leading-8 font-semibold text-mid" data-testid="no-data-value">
      No data yet
    </span>
  );
}

const REASON_LABELS: Record<string, string> = {
  hourly_spend: 'Spend burst',
  hourly_requests: 'Req velocity',
  context_bloat: '>120k context',
  retry_storm: 'Retry storm',
};

function anomalyStatusBadge(status: FinOpsAnomalyStatus): {
  label: string;
  tone: 'alert' | 'cobalt' | 'healthy' | 'neutral';
} {
  switch (status) {
    case 'acked':
      return { label: 'Acked', tone: 'cobalt' };
    case 'resolved':
      return { label: 'Resolved', tone: 'healthy' };
    case 'false_positive':
      return { label: 'False Positive', tone: 'neutral' };
    case 'open':
    default:
      return { label: 'Open', tone: 'alert' };
  }
}

export function FinOpsEfficiencyTab({
  data,
  canEditPolicy,
  displayCurrency,
  exchangeRateToUsd,
  onJumpToSimulator,
  onOpenScopePolicy,
  onNavigate,
}: FinOpsEfficiencyTabProps) {
  const { pushToast } = useToast();
  const [inspectTraceId, setInspectTraceId] = useState<string | null>(null);
  const [anomalies, setAnomalies] = useState<FinOpsAnomaly[]>([]);
  const [anomalyTotal, setAnomalyTotal] = useState(0);
  const [anomalyFilter, setAnomalyFilter] = useState<'open' | 'all'>('open');
  const [loadingAnomalies, setLoadingAnomalies] = useState(true);
  const [checkingAnomalies, setCheckingAnomalies] = useState(false);
  const [anomalyError, setAnomalyError] = useState<string | null>(null);
  const [updatingAnomalyId, setUpdatingAnomalyId] = useState<string | null>(null);

  // A page number belongs to one list. Another unit or another filter starts at page 1 again.
  const anomalyListKey = `${data.scope.scopeType}:${data.scope.scopeId}:${anomalyFilter}`;
  const [anomalyPaging, setAnomalyPaging] = useState({ listKey: anomalyListKey, page: 1 });
  const anomalyPage = anomalyPaging.listKey === anomalyListKey ? anomalyPaging.page : 1;

  const loadAnomalies = useCallback(
    async (evaluate = false, signal?: AbortSignal) => {
      if (evaluate) {
        setCheckingAnomalies(true);
      } else {
        setLoadingAnomalies(true);
      }
      setAnomalyError(null);
      try {
        const res = await listFinOpsAnomalies(
          {
            scopeType: data.scope.scopeType,
            scopeId: data.scope.scopeId,
            status: anomalyFilter === 'open' ? 'open' : 'all',
            evaluate,
            limit: ANOMALIES_PER_PAGE,
            offset: (anomalyPage - 1) * ANOMALIES_PER_PAGE,
          },
          { signal },
        );
        setAnomalies(res.anomalies);
        setAnomalyTotal(res.total);
        // The last row of the last page was closed, so show the page before it.
        if (res.anomalies.length === 0 && anomalyPage > 1) {
          const lastPage = Math.max(1, Math.ceil(res.total / ANOMALIES_PER_PAGE));
          setAnomalyPaging({ listKey: anomalyListKey, page: lastPage });
        }
        if (evaluate) {
          const newlyDetected = res.newlyDetectedCount ?? res.newlyDetected ?? 0;
          pushToast({
            variant: newlyDetected > 0 ? 'warning' : 'success',
            title: 'Spend anomaly check completed',
            description:
              newlyDetected > 0
                ? `Found ${newlyDetected} new spend anomal${newlyDetected === 1 ? 'y' : 'ies'}.`
                : 'Nothing new was found.',
          });
        }
      } catch (err) {
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : 'Unable to load spend anomalies';
        setAnomalyError(msg);
        if (evaluate) {
          pushToast({
            variant: 'error',
            title: 'Anomaly check failed',
            description: msg,
          });
        }
      } finally {
        if (!signal?.aborted) {
          setLoadingAnomalies(false);
          setCheckingAnomalies(false);
        }
      }
    },
    [
      data.scope.scopeType,
      data.scope.scopeId,
      anomalyFilter,
      anomalyListKey,
      anomalyPage,
      pushToast,
    ],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAnomalies(false, controller.signal);
    return () => controller.abort();
  }, [loadAnomalies]);

  async function handleUpdateAnomalyStatus(
    anomaly: FinOpsAnomaly,
    nextStatus: FinOpsAnomalyStatus,
  ) {
    setUpdatingAnomalyId(anomaly.anomalyId);
    try {
      await updateFinOpsAnomalyStatus(anomaly.anomalyId, nextStatus);
      await loadAnomalies(false);
      pushToast({
        variant: 'success',
        title: `Anomaly marked ${anomalyStatusBadge(nextStatus).label}`,
        description: `${anomaly.scopeName} (${anomaly.anomalyType === 'hourly_runaway' ? 'Hourly runaway' : 'Daily spike'}).`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Anomaly update failed',
        description: err instanceof Error ? err.message : 'Unable to update anomaly status',
      });
    } finally {
      setUpdatingAnomalyId((curr) => (curr === anomaly.anomalyId ? null : curr));
    }
  }

  const { kpis, varianceAttribution, runawayBursts, recommendations, thresholds } = data;
  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });

  const rateDeltaPct =
    kpis.previousBlendedUsdPer1mTokens && kpis.previousBlendedUsdPer1mTokens > 0
      ? ((kpis.blendedUsdPer1mTokens - kpis.previousBlendedUsdPer1mTokens) /
          kpis.previousBlendedUsdPer1mTokens) *
        100
      : null;

  // With no requests every rate below is 0, which would read as a perfect score.
  const hasRequests =
    data.modelEfficiency.some((m) => m.requestCount > 0) ||
    data.unitEconomicsDaily.some((d) => d.requests > 0);
  const hasSpendChange =
    varianceAttribution.currentPeriodUsd > 0 || varianceAttribution.previousPeriodUsd > 0;
  // Without requests a suggestion such as "used only 0% of its cap" says nothing about real use.
  const suggestions = hasRequests ? recommendations : [];

  function handleRecommendationAction(rec: FinOpsRecommendation) {
    if (rec.actionTarget === 'simulator') {
      onJumpToSimulator();
    } else if (rec.actionTarget === 'active_keys') {
      onNavigate('access', { accessTab: 'keys' });
    } else if (rec.actionTarget === 'audit_logs') {
      onNavigate('access', { accessTab: 'audit', auditPlane: 'finops' });
    } else if (rec.actionTarget === 'topups') {
      onNavigate('budgets', { budgetsTab: 'approvals' });
    } else {
      onOpenScopePolicy(rec.scopeType, rec.scopeId);
    }
  }

  return (
    <div className="space-y-5" data-testid="finops-efficiency-tab">
      {/* Band 1: 4 Diagnostic Efficiency KPIs */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Blended Unit Cost ($/1M Tokens) */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Blended unit cost</span>
            <Gauge className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            {hasRequests ? (
              <>
                <span
                  title={formatUsdSubtitle(kpis.blendedUsdPer1mTokens, 2) ?? undefined}
                  className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink"
                >
                  {fmtMoney(kpis.blendedUsdPer1mTokens)}
                </span>
                <span className="text-[12px] text-muted">/ 1M tok</span>
              </>
            ) : (
              <NoDataValue />
            )}
            {hasRequests && rateDeltaPct !== null ? (
              <span
                className={cn(
                  'ml-auto inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold',
                  rateDeltaPct <= 0 ? 'bg-positive-soft text-positive' : 'bg-well text-mid',
                )}
              >
                {rateDeltaPct <= 0 ? (
                  <TrendingDown className="size-3" />
                ) : (
                  <TrendingUp className="size-3" />
                )}
                {Math.abs(rateDeltaPct).toFixed(0)}%
              </span>
            ) : null}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {kpis.previousBlendedUsdPer1mTokens !== null
              ? `Prior period ${fmtMoney(kpis.previousBlendedUsdPer1mTokens)} / 1M tok`
              : hasRequests
                ? 'Effective rate across all models & cache reads'
                : NO_DATA_HINT}
          </p>
        </article>

        {/* KPI 2: Hidden Reasoning / Thinking Tax */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Reasoning / thinking tax</span>
            <Brain className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            {hasRequests ? (
              <>
                <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
                  {formatPercent(kpis.thinkingCostSharePct)}
                </span>
                <span className="text-[12px] text-muted">of output spend</span>
              </>
            ) : (
              <NoDataValue />
            )}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {hasRequests ? (
              <>
                <strong
                  title={formatUsdSubtitle(kpis.thinkingTaxUsd, 2) ?? undefined}
                  className="text-ink"
                >
                  {fmtMoney(kpis.thinkingTaxUsd)}
                </strong>{' '}
                hidden reasoning · {kpis.thinkingToOutputRatio.toFixed(1)}× think:output ratio
              </>
            ) : (
              NO_DATA_HINT
            )}
          </p>
        </article>

        {/* KPI 3: Missed Prompt Cache Opportunity */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Missed cache opportunity</span>
            <Database className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            {hasRequests ? (
              <>
                <span
                  title={formatUsdSubtitle(kpis.missedCacheOpportunityUsd, 2) ?? undefined}
                  className={cn(
                    'font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em]',
                    kpis.missedCacheOpportunityUsd > 0 ? 'text-plot' : 'text-positive',
                  )}
                >
                  {fmtMoney(kpis.missedCacheOpportunityUsd)}
                </span>
                <span className="text-[12px] text-muted">recoverable</span>
              </>
            ) : (
              <NoDataValue />
            )}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {hasRequests ? (
              <>
                Actual <strong className="text-ink">{formatPercent(kpis.cacheHitRatePct)}</strong>{' '}
                vs. {thresholds.cacheTargetPct}% target
              </>
            ) : (
              NO_DATA_HINT
            )}
          </p>
        </article>

        {/* KPI 4: Long-Context Cliffs & Gateway Friction */}
        <article className="ledger-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-mid">Long-context &amp; friction</span>
            <Layers className="size-3.5 text-muted" strokeWidth={1.75} />
          </div>
          <div className="mt-2.5 flex items-baseline gap-2">
            {hasRequests ? (
              <>
                <span className="font-mono-tabular text-[26px] leading-8 font-bold tracking-[-0.02em] text-ink">
                  {kpis.longContextCliffRequests.toLocaleString('en-US')}
                </span>
                <span className="text-[12px] text-muted">cliff calls</span>
              </>
            ) : (
              <NoDataValue />
            )}
            {kpis.frictionEventsCount > 0 ? (
              <span className="ml-auto rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-mid">
                {kpis.frictionEventsCount} errors/blocks
              </span>
            ) : null}
          </div>
          <p className="mt-3 text-[11.5px] text-mid tabular-nums">
            {hasRequests
              ? `${kpis.contextBloat100kRequests} calls >100k in · 429:${kpis.frictionBreakdown.budget429} · 499:${kpis.frictionBreakdown.disconnect499} · 5xx:${kpis.frictionBreakdown.upstream5xx}`
              : NO_DATA_HINT}
          </p>
        </article>
      </section>

      {/* Band 2: Model Cost-vs-Volume Matrix & Pareto Spend Concentration */}
      {hasRequests ? (
        <>
          <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <ModelEfficiencyMatrixChart
              models={data.modelEfficiency}
              displayCurrency={displayCurrency}
              exchangeRateToUsd={exchangeRateToUsd}
            />
            <ParetoConcentrationCard
              concentration={data.concentration}
              displayCurrency={displayCurrency}
              exchangeRateToUsd={exchangeRateToUsd}
            />
          </section>

          {/* Band 3: Daily Unit Economics Trend */}
          <UnitEconomicsTrendPanel
            daily={data.unitEconomicsDaily}
            cacheTargetPct={thresholds.cacheTargetPct}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
          />
        </>
      ) : (
        <section className="ledger-surface" data-testid="efficiency-charts-empty">
          <EmptyState
            title="No data yet"
            description="Model costs, spend by person and daily trends show here once people send requests."
          />
        </section>
      )}

      {/* Band 4: Period Variance Drivers + Runaway Agent Burst Watchlist */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Spend Variance Attribution */}
        <article className="ledger-surface p-6" data-testid="variance-attribution-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                Period spend drivers
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">
                Top scope and model movers driving period-over-period delta.
              </p>
            </div>
            {hasSpendChange ? (
              <span
                title={formatUsdSubtitle(varianceAttribution.totalDeltaUsd, 2) ?? undefined}
                className={cn(
                  'rounded-md px-2 py-0.5 font-mono-tabular text-[12px] font-semibold',
                  varianceAttribution.totalDeltaUsd <= 0
                    ? 'bg-positive-soft text-positive'
                    : 'bg-well text-ink',
                )}
              >
                {varianceAttribution.totalDeltaUsd >= 0 ? '+' : '-'}
                {fmtMoney(Math.abs(varianceAttribution.totalDeltaUsd))}
                {varianceAttribution.totalDeltaPct !== null
                  ? ` (${varianceAttribution.totalDeltaPct >= 0 ? '+' : ''}${varianceAttribution.totalDeltaPct.toFixed(0)}%)`
                  : ''}
              </span>
            ) : (
              <span className="shrink-0 rounded-md bg-well px-2 py-0.5 text-[12px] font-medium text-mid">
                No data yet
              </span>
            )}
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Top scope movers
              </h3>
              {varianceAttribution.topScopeDrivers.length === 0 ? (
                <p className="mt-2 text-[12px] text-muted">No scope spend variance</p>
              ) : (
                <ul className="mt-2 divide-y divide-line text-[12.5px]">
                  {varianceAttribution.topScopeDrivers.slice(0, 4).map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                      <span className="truncate font-medium text-ink">{d.label}</span>
                      <span className="shrink-0 font-mono-tabular text-[12px]">
                        <span className={d.deltaUsd > 0 ? 'text-ink' : 'text-positive'}>
                          {d.deltaUsd >= 0 ? '+' : '-'}
                          {fmtMoney(Math.abs(d.deltaUsd))}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Top model movers
              </h3>
              {varianceAttribution.topModelDrivers.length === 0 ? (
                <p className="mt-2 text-[12px] text-muted">No model spend variance</p>
              ) : (
                <ul className="mt-2 divide-y divide-line text-[12.5px]">
                  {varianceAttribution.topModelDrivers.slice(0, 4).map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 py-2">
                      <span className="truncate font-medium text-ink">{d.label}</span>
                      <span className="shrink-0 font-mono-tabular text-[12px]">
                        <span className={d.deltaUsd > 0 ? 'text-ink' : 'text-positive'}>
                          {d.deltaUsd >= 0 ? '+' : '-'}
                          {fmtMoney(Math.abs(d.deltaUsd))}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {data.effortBreakdown.length > 1 ? (
            <div className="mt-4 border-t border-line pt-3.5">
              <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                Reasoning effort distribution
              </h3>
              <div className="mt-2 flex flex-wrap gap-2">
                {data.effortBreakdown.map((ef) => (
                  <span
                    key={ef.tier}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1 font-mono-tabular text-[11.5px] text-ink"
                  >
                    <span className="font-sans font-medium text-mid">{ef.label}</span>
                    <strong>{fmtMoney(ef.totalUsd)}</strong>
                    <span className="text-muted">({ef.sharePct.toFixed(0)}%)</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </article>

        {/* Runaway Agent Burst & Outlier Watchlist */}
        <article className="ledger-surface p-6" data-testid="runaway-bursts-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-1.5 text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                <Flame className="size-4 text-muted" strokeWidth={1.75} />
                Runaway agent burst watch
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">
                Flags single-user hourly bursts (≥{fmtMoney(thresholds.runawayHourlyUsdThreshold, 0)}/hr,
                ≥{thresholds.runawayHourlyReqThreshold} req/hr, &gt;120k input bloat, or retry storms).
              </p>
            </div>
            <span
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 font-mono-tabular text-[11.5px] font-semibold',
                runawayBursts.length > 0
                  ? 'bg-status-alert-bg text-status-alert'
                  : hasRequests
                    ? 'bg-positive-soft text-positive'
                    : 'bg-well text-mid',
              )}
            >
              {hasRequests || runawayBursts.length > 0
                ? `${runawayBursts.length} flagged`
                : 'No data yet'}
            </span>
          </div>

          {runawayBursts.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-[13px] font-medium text-ink">
                {hasRequests ? 'No runaway bursts detected' : 'No data yet'}
              </p>
              <p className="mt-1 text-[12px] text-muted">
                {hasRequests
                  ? 'Hourly spend, velocity, and context size stayed within guardrails over the last 14 days.'
                  : NO_DATA_HINT}
              </p>
            </div>
          ) : (
            <div className="mt-4 divide-y divide-line">
              {runawayBursts.slice(0, 5).map((b) => (
                <div
                  key={`${b.userId}-${b.hourIso}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0 text-[12.5px]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-ink">{b.displayName}</span>
                      <span className="text-[11px] text-muted">{b.teamName}</span>
                      {b.triggerReasons.map((r) => (
                        <span
                          key={r}
                          className="rounded bg-status-alert-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-alert"
                        >
                          {REASON_LABELS[r] ?? r}
                        </span>
                      ))}
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                      {formatDateTime(b.hourIso)} · {b.requestCount} req ·{' '}
                      {formatTokens(b.avgInputTokens)} avg in · {b.topModel}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      title={formatUsdSubtitle(b.spendUsd, 2) ?? undefined}
                      className="font-mono-tabular font-semibold text-ink"
                    >
                      {fmtMoney(b.spendUsd)}/hr
                    </span>
                    {b.sampleTraceId ? (
                      <button
                        type="button"
                        onClick={() => setInspectTraceId(b.sampleTraceId)}
                        className="rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-plot hover:bg-well"
                      >
                        Trace
                      </button>
                    ) : null}
                    {canEditPolicy ? (
                      <button
                        type="button"
                        onClick={() => onOpenScopePolicy('team', b.teamId)}
                        className="rounded-md border border-line bg-card px-2 py-1 text-[11px] font-medium text-mid hover:bg-well hover:text-ink"
                      >
                        <SlidersHorizontal className="inline size-3 mr-1" />
                        Cap
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </article>
      </section>

      {/* Band 4B: Detected Spend Anomalies (Server-Persisted Z-Score & Runaway Detection) */}
      <section className="ledger-surface overflow-hidden" data-testid="finops-anomalies-panel">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="size-4 text-plot" strokeWidth={1.75} />
              <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
                Detected spend anomalies
              </h2>
              <span
                className={cn(
                  'rounded-md px-2 py-0.5 font-mono-tabular text-[11px] font-semibold',
                  anomalies.some((a) => a.status === 'open')
                    ? 'bg-status-alert-bg text-status-alert'
                    : 'bg-well text-mid',
                )}
              >
                {anomalyTotal.toLocaleString('en-US')} {anomalyFilter === 'open' ? 'open' : 'total'}
              </span>
            </div>
            <p className="mt-0.5 text-[12px] text-muted">
              Statistical daily spike and hourly runaway anomalies detected across{' '}
              <span className="font-medium text-ink">{data.scope.scopeName}</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Filter spend anomalies"
              className="inline-flex rounded-lg border border-line bg-well p-0.5 text-[11.5px]"
            >
              <button
                type="button"
                data-testid="anomalies-filter-open"
                onClick={() => setAnomalyFilter('open')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  anomalyFilter === 'open'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Open
              </button>
              <button
                type="button"
                data-testid="anomalies-filter-all"
                onClick={() => setAnomalyFilter('all')}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  anomalyFilter === 'all'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                All
              </button>
            </div>

            <button
              type="button"
              id="btn-run-anomaly-check"
              data-testid="btn-run-anomaly-check"
              disabled={checkingAnomalies}
              onClick={() => void loadAnomalies(true)}
              className="ledger-btn-secondary h-8 px-3 text-[12px]"
            >
              <RefreshCw
                className={cn('size-3.5 text-plot', checkingAnomalies && 'animate-spin')}
                strokeWidth={1.75}
              />
              {checkingAnomalies ? 'Checking…' : 'Run Check'}
            </button>
          </div>
        </div>

        {anomalyError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 text-xs text-status-blocked">
            <span>{anomalyError}</span>
            <button
              type="button"
              onClick={() => void loadAnomalies(false)}
              className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
            >
              Retry
            </button>
          </div>
        ) : loadingAnomalies && anomalies.length === 0 ? (
          <div className="px-6 py-8 text-center text-xs text-muted">
            Loading detected spend anomalies…
          </div>
        ) : anomalies.length === 0 ? (
          <div className="px-6 py-8 text-center">
            <p className="text-[13px] font-medium text-ink">
              {!hasRequests
                ? 'No data yet'
                : anomalyFilter === 'open'
                  ? 'No open spend anomalies'
                  : 'No spend anomalies recorded'}
            </p>
            <p className="mt-1 text-[12px] text-muted">
              Click <strong className="text-ink">Run Check</strong> to evaluate current daily and
              hourly spend against rolling baselines.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-line">
            {anomalies.map((anomaly) => {
              const badge = anomalyStatusBadge(anomaly.status);
              const isBusy = updatingAnomalyId === anomaly.anomalyId;
              const ratio =
                anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : null;

              return (
                <div
                  key={anomaly.anomalyId}
                  data-testid={`anomaly-row-${anomaly.anomalyId}`}
                  className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 transition-colors hover:bg-surface-hover"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag
                        label={anomaly.severity === 'critical' ? 'CRITICAL' : 'WARNING'}
                        tone={anomaly.severity === 'critical' ? 'blocked' : 'alert'}
                        mono
                      />
                      <span className="rounded bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid">
                        {anomaly.anomalyType === 'hourly_runaway'
                          ? 'Hourly runaway'
                          : 'Daily spike'}
                      </span>
                      <span className="truncate text-[13px] font-semibold text-ink">
                        {anomaly.scopeName}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-muted">
                        {formatScopeLabel(anomaly.scopeType)}
                      </span>
                      <StatusTag label={badge.label} tone={badge.tone} />
                    </div>
                    <p className="font-mono-tabular text-[11.5px] text-mid">
                      {describeSpendTime(anomaly)}:{' '}
                      <strong className="text-ink">{fmtMoney(anomaly.observedUsd)}</strong> vs.
                      baseline <strong className="text-ink">{fmtMoney(anomaly.baselineUsd)}</strong>
                      {ratio !== null ? ` (${ratio.toFixed(1)}×)` : ''} · z=
                      {anomaly.zScore.toFixed(1)}σ
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {anomaly.status === 'open' ? (
                      <button
                        type="button"
                        data-testid={`anomaly-ack-${anomaly.anomalyId}`}
                        disabled={isBusy}
                        onClick={() => void handleUpdateAnomalyStatus(anomaly, 'acked')}
                        className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                      >
                        Ack
                      </button>
                    ) : null}
                    {anomaly.status === 'open' || anomaly.status === 'acked' ? (
                      <>
                        <button
                          type="button"
                          data-testid={`anomaly-resolve-${anomaly.anomalyId}`}
                          disabled={isBusy}
                          onClick={() => void handleUpdateAnomalyStatus(anomaly, 'resolved')}
                          className="ledger-btn-secondary h-7 px-2.5 text-[11.5px] text-positive"
                        >
                          Resolve
                        </button>
                        <button
                          type="button"
                          data-testid={`anomaly-fp-${anomaly.anomalyId}`}
                          disabled={isBusy}
                          onClick={() => void handleUpdateAnomalyStatus(anomaly, 'false_positive')}
                          className="inline-flex h-7 items-center rounded-lg border border-line bg-card px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
                        >
                          False Positive
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {anomalyTotal > ANOMALIES_PER_PAGE ? (
          <PaginationBar
            page={anomalyPage}
            pageSize={ANOMALIES_PER_PAGE}
            total={anomalyTotal}
            totalPages={Math.ceil(anomalyTotal / ANOMALIES_PER_PAGE)}
            itemLabel="anomalies"
            onPageChange={(page) => setAnomalyPaging({ listKey: anomalyListKey, page })}
          />
        ) : null}
      </section>

      {/* Band 5: Deterministic Actionable Optimization Playbook */}
      <section className="ledger-surface overflow-hidden" data-testid="finops-recommendations-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-6 py-4">
          <div>
            <h2 className="text-[15.5px] font-semibold tracking-[-0.015em] text-ink">
              FinOps optimization playbook
            </h2>
            <p className="mt-0.5 text-[12px] text-muted">
              Deterministic recommendations derived strictly from live gateway telemetry and budget utilization.
            </p>
          </div>
          <span className="font-mono-tabular text-[12px] text-mid">
            {suggestions.length} action{suggestions.length === 1 ? '' : 's'}
          </span>
        </div>

        {suggestions.length === 0 ? (
          <EmptyState
            title={hasRequests ? 'Operating efficiently' : 'No data yet'}
            description={
              hasRequests
                ? 'No high-impact token waste, chronic top-up friction, or stranded allocation issues detected in this window.'
                : 'Suggestions show here once people send requests.'
            }
          />
        ) : (
          <div className="divide-y divide-line">
            {suggestions.map((rec) => (
              <div
                key={rec.id}
                className="flex flex-wrap items-center justify-between gap-4 px-6 py-4 transition-colors hover:bg-surface-hover"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {rec.severity === 'high' ? (
                      <AlertTriangle className="size-3.5 shrink-0 text-status-alert" />
                    ) : null}
                    <span className="text-[13.5px] font-semibold text-ink">{rec.title}</span>
                    {rec.estimatedMonthlySavingsUsd !== null && rec.estimatedMonthlySavingsUsd > 0 ? (
                      <span
                        title={formatUsdSubtitle(rec.estimatedMonthlySavingsUsd, 0) ?? undefined}
                        className="rounded-md bg-positive-soft px-2 py-0.5 font-mono-tabular text-[11.5px] font-semibold text-positive"
                      >
                        Est. +{fmtMoney(rec.estimatedMonthlySavingsUsd, 0)}/mo
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-mid">{rec.detail}</p>
                </div>

                <button
                  type="button"
                  onClick={() => handleRecommendationAction(rec)}
                  className="ledger-btn-secondary shrink-0 text-[12px]"
                >
                  {rec.actionLabel}
                  <ArrowRight className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <TraceWaterfallDrawer
        traceId={inspectTraceId}
        onClose={() => setInspectTraceId(null)}
      />
    </div>
  );
}
