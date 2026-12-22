import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DisplayCurrency,
  FinOpsAnomaly,
  FinOpsAnomalyStatus,
  FinOpsEfficiencyResponse,
  FinOpsRecommendation,
} from '@agy/shared';
import { RefreshCw } from 'lucide-react';
import {
  listFinOpsAnomalies,
  updateFinOpsAnomalyStatus,
  type ExtendedTokenUsageAnalyticsResponse,
} from '../../api/client';
import { Link } from '../../router';
import { canOpenPage, type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatPercent, formatTokens, formatUsdSubtitle } from '../../utils/format';
import { ModelEfficiencyMatrixChart, UnitEconomicsTrendPanel } from '../charts/FinOpsCharts';
import {
  computeCombinedMonthlySavings,
  formatHumanDate,
  formatHumanDateTime,
  formatSummaryMoney,
  formatTableMoney,
  formatUnitMoney,
  formatWholeMoney,
  sanitizePlainText,
} from '../finops/finopsFormat';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { EmptyNote, LoadError, Section, Skeleton, Stat, linkClass } from '../ui/Page';

const ANOMALIES_PER_PAGE = 10;

const BURST_REASON_LABELS: Record<string, string> = {
  hourly_spend: 'High hourly spend',
  hourly_requests: 'High request rate',
  context_bloat: 'Very large prompts',
  retry_storm: 'Repeated retries',
};

function describeAnomalyTime(anomaly: FinOpsAnomaly, timeZone?: string): string {
  if (anomaly.anomalyType === 'daily_spike') {
    try {
      const { date } = JSON.parse(anomaly.detailJson ?? '{}') as { date?: unknown };
      if (typeof date === 'string') return formatHumanDate(date, timeZone);
    } catch {
      // Fall back to detection timestamp.
    }
  }
  return formatHumanDateTime(anomaly.detectedAt, timeZone);
}

function anomalyStatusLabel(status: FinOpsAnomalyStatus): string {
  switch (status) {
    case 'acked':
      return 'Acknowledged';
    case 'resolved':
      return 'Resolved';
    case 'false_positive':
      return 'Not an issue';
    case 'open':
    default:
      return 'Open';
  }
}

export function SavingsOpportunitiesView({
  efficiency,
  usage,
  usageLoading,
  periodLabel,
  displayCurrency,
  exchangeRateToUsd,
}: {
  efficiency: FinOpsEfficiencyResponse;
  usage: ExtendedTokenUsageAnalyticsResponse | null;
  usageLoading: boolean;
  periodLabel: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}) {
  const { role, can, access, refreshInbox } = useSession();
  const { pushToast } = useToast();

  const [inspectTraceId, setInspectTraceId] = useState<string | null>(null);
  const [showAllBursts, setShowAllBursts] = useState(false);
  const [anomalies, setAnomalies] = useState<FinOpsAnomaly[]>([]);
  const [anomalyTotal, setAnomalyTotal] = useState(0);
  const [anomalyFilter, setAnomalyFilter] = useState<'open' | 'all'>('open');
  const [loadingAnomalies, setLoadingAnomalies] = useState(true);
  const [checkingAnomalies, setCheckingAnomalies] = useState(false);
  const [anomalyError, setAnomalyError] = useState<string | null>(null);
  const [updatingAnomalyId, setUpdatingAnomalyId] = useState<string | null>(null);

  const anomalyListKey = `${efficiency.scope.scopeType}:${efficiency.scope.scopeId}:${anomalyFilter}`;
  const [anomalyPaging, setAnomalyPaging] = useState({ listKey: anomalyListKey, page: 1 });
  const anomalyPage = anomalyPaging.listKey === anomalyListKey ? anomalyPaging.page : 1;

  const canTriageAnomalies = role === null || role === 'org_admin' || role === 'bu_admin';

  const loadAnomalies = useCallback(
    async (evaluate = false, signal?: AbortSignal) => {
      if (evaluate) setCheckingAnomalies(true);
      else setLoadingAnomalies(true);
      setAnomalyError(null);
      try {
        const res = await listFinOpsAnomalies(
          {
            scopeType: efficiency.scope.scopeType,
            scopeId: efficiency.scope.scopeId,
            status: anomalyFilter === 'open' ? 'open' : 'all',
            evaluate,
            limit: ANOMALIES_PER_PAGE,
            offset: (anomalyPage - 1) * ANOMALIES_PER_PAGE,
          },
          { signal },
        );
        setAnomalies(res.anomalies);
        setAnomalyTotal(res.total);
        if (res.anomalies.length === 0 && anomalyPage > 1) {
          const lastPage = Math.max(1, Math.ceil(res.total / ANOMALIES_PER_PAGE));
          setAnomalyPaging({ listKey: anomalyListKey, page: lastPage });
        }
        if (evaluate) {
          const newlyDetected = res.newlyDetectedCount ?? res.newlyDetected ?? 0;
          pushToast({
            variant: newlyDetected > 0 ? 'warning' : 'success',
            title: 'Spend check finished',
            description:
              newlyDetected > 0
                ? `Found ${newlyDetected} new unusual spend ${newlyDetected === 1 ? 'event' : 'events'}.`
                : 'No new unusual spend was found.',
          });
          if (newlyDetected > 0) refreshInbox();
        }
      } catch (err) {
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : 'Unusual spend events could not be loaded.';
        setAnomalyError(msg);
        if (evaluate) {
          pushToast({ variant: 'error', title: 'Spend check failed', description: msg });
        }
      } finally {
        if (!signal?.aborted) {
          setLoadingAnomalies(false);
          setCheckingAnomalies(false);
        }
      }
    },
    [
      efficiency.scope.scopeType,
      efficiency.scope.scopeId,
      anomalyFilter,
      anomalyListKey,
      anomalyPage,
      pushToast,
      refreshInbox,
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
      refreshInbox();
      pushToast({
        variant: 'success',
        title: `Marked as ${anomalyStatusLabel(nextStatus).toLowerCase()}`,
        description: anomaly.scopeName,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Status update failed',
        description: err instanceof Error ? err.message : 'Could not update this item.',
      });
    } finally {
      setUpdatingAnomalyId((curr) => (curr === anomaly.anomalyId ? null : curr));
    }
  }

  const fmtSummary = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtWhole = (usd: number) => formatWholeMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtTable = (usd: number) => formatTableMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtUnit = (usd: number) => formatUnitMoney(usd, displayCurrency, exchangeRateToUsd);

  const { kpis, runawayBursts, recommendations, thresholds } = efficiency;

  const hasRequests =
    efficiency.modelEfficiency.some((m) => m.requestCount > 0) ||
    efficiency.unitEconomicsDaily.some((d) => d.requests > 0) ||
    (usage?.summary.requestCount ?? 0) > 0;

  const activeRecs = useMemo(
    () => (hasRequests ? recommendations : []),
    [hasRequests, recommendations],
  );

  const combinedSavings = useMemo(
    () => computeCombinedMonthlySavings(efficiency, activeRecs),
    [efficiency, activeRecs],
  );

  const cacheSavedUsd = usage?.summary.cacheSavingsUsd ?? 0;
  const downgradeSavedUsd = usage?.summary.downgradeSavingsUsd ?? 0;
  const realizedSavedUsd = cacheSavedUsd + downgradeSavedUsd;

  const rateDeltaPct =
    kpis.previousBlendedUsdPer1mTokens && kpis.previousBlendedUsdPer1mTokens > 0
      ? ((kpis.blendedUsdPer1mTokens - kpis.previousBlendedUsdPer1mTokens) /
          kpis.previousBlendedUsdPer1mTokens) *
        100
      : null;

  function resolveRecommendationLink(rec: FinOpsRecommendation): {
    label: string;
    to: RouteInput;
  } {
    switch (rec.category) {
      case 'model_routing':
        if (rec.id.startsWith('rec-runaway-')) {
          return canOpenPage('guardrails', access)
            ? { label: 'Review guardrails', to: { page: 'guardrails' } }
            : { label: 'Review budgets', to: { page: 'budgets' } };
        }
        return { label: 'Try in planner', to: { page: 'savings', view: 'plan' } };
      case 'prompt_cache':
        return { label: 'Try cache target', to: { page: 'savings', view: 'plan' } };
      case 'thinking_tax':
        return { label: 'Model effort change', to: { page: 'savings', view: 'plan' } };
      case 'long_context':
        return can.canViewFinopsAndToolAudit
          ? { label: 'Inspect requests', to: { page: 'costs', view: 'requests' } }
          : { label: 'Review models', to: { page: 'models' } };
      case 'budget_rightsize':
        return { label: 'Rebalance budget', to: { page: 'chargeback' } };
      case 'chronic_topups':
        return { label: 'Review cap in Budgets', to: { page: 'budgets' } };
      case 'idle_keys':
        return can.canManageDevicesAndKeys
          ? { label: 'Review keys', to: { page: 'access', view: 'keys' } }
          : { label: 'Open People', to: { page: 'people' } };
      default:
        return { label: 'Try a change', to: { page: 'savings', view: 'plan' } };
    }
  }

  return (
    <div className="space-y-8" data-testid="savings-opportunities-view">
      {/* Top two summary figures — clean hairline layout */}
      <section
        aria-label="Savings summary"
        className="grid grid-cols-1 gap-8 border-y border-line py-6 md:grid-cols-2 md:divide-x md:divide-line"
      >
        <div className="min-w-0">
          <p className="text-small text-mid">Could save each month</p>
          <p
            data-testid="savings-combined-potential"
            title={
              hasRequests && combinedSavings.combinedMonthlyUsd > 0
                ? (formatUsdSubtitle(combinedSavings.combinedMonthlyUsd, 0) ?? undefined)
                : undefined
            }
            className={cn(
              'mt-1 font-mono-tabular text-display font-semibold',
              hasRequests && combinedSavings.combinedMonthlyUsd > 0 ? 'text-ink' : 'text-mid',
            )}
          >
            {!hasRequests
              ? 'No data yet'
              : combinedSavings.combinedMonthlyUsd > 0
                ? fmtSummary(combinedSavings.combinedMonthlyUsd)
                : fmtSummary(0)}
          </p>
          <p className="mt-1.5 max-w-[54ch] text-small text-muted">
            {!hasRequests
              ? 'Estimates appear once people send requests.'
              : combinedSavings.combinedMonthlyUsd > 0
                ? 'Combined non-overlapping total across the recommendations below, so overlapping changes are not counted twice.'
                : 'No high-impact savings opportunities are open right now.'}
          </p>
          {hasRequests ? (
            <p className="mt-2.5 text-body">
              <Link to={{ page: 'savings', view: 'plan' }} className={linkClass}>
                Try these changes in the planner
              </Link>
            </p>
          ) : null}
        </div>

        <div className="min-w-0 md:pl-8">
          <p className="text-small text-mid">Already saved ({periodLabel.toLowerCase()})</p>
          {usageLoading && !usage ? (
            <div className="mt-2 space-y-2">
              <Skeleton className="h-8 w-32" />
              <Skeleton className="h-4 w-60" />
            </div>
          ) : (
            <>
              <p
                data-testid="savings-already-realised"
                title={
                  hasRequests && realizedSavedUsd > 0
                    ? (formatUsdSubtitle(realizedSavedUsd, 0) ?? undefined)
                    : undefined
                }
                className={cn(
                  'mt-1 font-mono-tabular text-display font-semibold',
                  hasRequests && realizedSavedUsd > 0 ? 'text-positive' : 'text-mid',
                )}
              >
                {hasRequests ? fmtSummary(realizedSavedUsd) : 'No data yet'}
              </p>
              <p className="mt-1.5 text-small text-muted tabular-nums">
                {hasRequests ? (
                  <>
                    Cache hits{' '}
                    <span className="font-mono-tabular font-medium text-ink">
                      {fmtSummary(cacheSavedUsd)}
                    </span>{' '}
                    · Moving to cheaper models{' '}
                    <span className="font-mono-tabular font-medium text-ink">
                      {fmtSummary(downgradeSavedUsd)}
                    </span>
                    {usage?.roi && usage.roi.effectiveDiscountPct > 0
                      ? ` (${usage.roi.effectiveDiscountPct.toFixed(0)}% off list spend)`
                      : ''}
                  </>
                ) : (
                  'Shows savings from prompt caching and cheaper fallback models.'
                )}
              </p>
            </>
          )}
        </div>
      </section>

      {/* Recommendations list */}
      <Section
        title="Recommendations"
        hint={
          activeRecs.length > 0
            ? 'Ordered by monthly impact. Each action links to where you can test or apply the change.'
            : undefined
        }
        action={
          <Link to={{ page: 'models' }} className={linkClass}>
            Review models
          </Link>
        }
        testId="savings-recommendations-section"
      >
        {activeRecs.length === 0 ? (
          <EmptyNote
            title={hasRequests ? 'No open recommendations' : 'No requests yet'}
            body={
              hasRequests
                ? 'Model mix, prompt caching, and request lengths are within targets for this period.'
                : 'Recommendations will appear here once people start using models.'
            }
          />
        ) : (
          <ul className="divide-y divide-line border-t border-line">
            {activeRecs.map((rec) => {
              const action = resolveRecommendationLink(rec);
              const estUsd = rec.estimatedMonthlySavingsUsd;
              return (
                <li
                  key={rec.id}
                  data-testid={`savings-rec-${rec.id}`}
                  className="flex flex-col gap-3 py-4 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <p className="text-body font-semibold text-ink">
                        {sanitizePlainText(rec.title)}
                      </p>
                      {rec.severity === 'high' ? (
                        <span className="text-caption font-medium text-status-alert">
                          High impact
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 max-w-[72ch] text-small text-mid">
                      {sanitizePlainText(rec.detail)}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-baseline gap-4 sm:justify-end">
                    {estUsd !== null && estUsd > 0 ? (
                      <span
                        title={formatUsdSubtitle(estUsd, 0) ?? undefined}
                        className="font-mono-tabular text-body font-semibold text-positive"
                      >
                        {fmtSummary(estUsd)} / month
                      </span>
                    ) : null}
                    <Link to={action.to} className={cn(linkClass, 'text-body whitespace-nowrap')}>
                      {action.label}
                    </Link>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {/* Supporting efficiency diagnostics below hairlines */}
      <Section
        title="Where efficiency comes from"
        hint={`Measured across ${efficiency.scope.scopeName} during ${periodLabel.toLowerCase()}.`}
        className="border-t border-line pt-6"
      >
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
          <Stat
            label="Cache hit rate"
            value={hasRequests ? formatPercent(kpis.cacheHitRatePct) : 'Not measured'}
            note={
              hasRequests
                ? `Target ${thresholds.cacheTargetPct}% · ${fmtSummary(kpis.missedCacheOpportunityUsd)} recoverable`
                : 'Appears once requests are recorded'
            }
            tone={
              !hasRequests
                ? 'plain'
                : kpis.cacheHitRatePct >= thresholds.cacheTargetPct
                  ? 'good'
                  : 'watch'
            }
          />
          <Stat
            label="Reasoning token share"
            value={hasRequests ? formatPercent(kpis.thinkingCostSharePct) : 'Not measured'}
            note={
              hasRequests
                ? `${fmtSummary(kpis.thinkingTaxUsd)} of output spend · ${kpis.thinkingToOutputRatio.toFixed(1)}× reasoning to answer`
                : 'Appears once requests are recorded'
            }
          />
          <Stat
            label="Long prompts"
            value={
              hasRequests
                ? kpis.longContextCliffRequests.toLocaleString('en-US')
                : 'Not measured'
            }
            note={
              hasRequests
                ? `${kpis.contextBloat100kRequests.toLocaleString('en-US')} calls over 100k input tokens`
                : 'Appears once requests are recorded'
            }
            tone={hasRequests && kpis.longContextCliffRequests > 0 ? 'watch' : 'plain'}
          />
          <Stat
            label="Blended rate per 1M tokens"
            value={hasRequests ? fmtUnit(kpis.blendedUsdPer1mTokens) : 'Not measured'}
            note={
              hasRequests && kpis.previousBlendedUsdPer1mTokens !== null && rateDeltaPct !== null
                ? `Prior period ${fmtUnit(kpis.previousBlendedUsdPer1mTokens)} (${rateDeltaPct >= 0 ? '+' : ''}${rateDeltaPct.toFixed(0)}%)`
                : hasRequests
                  ? 'Across all models and cache reads'
                  : 'Appears once requests are recorded'
            }
            tone={
              hasRequests && rateDeltaPct !== null && rateDeltaPct < -2
                ? 'good'
                : 'plain'
            }
          />
        </div>

        {hasRequests ? (
          <div className="mt-8 grid grid-cols-1 gap-10 border-t border-line pt-6 lg:grid-cols-12">
            <div className="lg:col-span-6">
              <ModelEfficiencyMatrixChart
                models={efficiency.modelEfficiency}
                displayCurrency={displayCurrency}
                exchangeRateToUsd={exchangeRateToUsd}
                flat
              />
            </div>
            <div className="border-t border-line pt-6 lg:col-span-6 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
              <UnitEconomicsTrendPanel
                daily={efficiency.unitEconomicsDaily}
                cacheTargetPct={thresholds.cacheTargetPct}
                displayCurrency={displayCurrency}
                exchangeRateToUsd={exchangeRateToUsd}
                flat
              />
            </div>
          </div>
        ) : null}
      </Section>

      {/* High-frequency burst watch */}
      <Section
        title="High-frequency burst watch"
        hint={`People who spent at least ${fmtWhole(thresholds.runawayHourlyUsdThreshold)} or sent ${thresholds.runawayHourlyReqThreshold}+ requests in a single hour over the last 14 days.`}
        action={
          can.canViewFinopsAndToolAudit ? (
            <Link to={{ page: 'costs', view: 'requests' }} className={linkClass}>
              Inspect requests
            </Link>
          ) : undefined
        }
        className="border-t border-line pt-6"
        testId="savings-burst-watch-section"
      >
        {runawayBursts.length === 0 ? (
          <EmptyNote
            title={hasRequests ? 'No high-frequency bursts flagged' : 'No data yet'}
            body={
              hasRequests
                ? 'Hourly spend, request velocity, and prompt sizes stayed within thresholds over the last 14 days.'
                : 'Hourly burst checks appear once people send requests.'
            }
          />
        ) : (
          <>
            <ul className="divide-y divide-line border-t border-line">
              {(showAllBursts ? runawayBursts.slice(0, 12) : runawayBursts.slice(0, 4)).map((b) => (
                <li
                  key={`${b.userId}-${b.hourIso}`}
                  className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                      <span className="text-body font-semibold text-ink">{b.displayName}</span>
                      <span className="text-small text-muted">{b.teamName}</span>
                      {b.triggerReasons.map((r) => (
                        <span
                          key={r}
                          className="text-caption font-medium text-status-alert"
                        >
                          {BURST_REASON_LABELS[r] ?? r}
                        </span>
                      ))}
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-small text-muted">
                      {formatHumanDateTime(b.hourIso, efficiency.timezone)} ·{' '}
                      {b.requestCount.toLocaleString('en-US')}{' '}
                      {b.requestCount === 1 ? 'request' : 'requests'} ·{' '}
                      {formatTokens(b.avgInputTokens)} average input tokens · {b.topModel}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    <span
                      title={formatUsdSubtitle(b.spendUsd, 2) ?? undefined}
                      className="font-mono-tabular text-body font-semibold text-ink"
                    >
                      {fmtTable(b.spendUsd)} / hour
                    </span>
                    {b.sampleTraceId ? (
                      <button
                        type="button"
                        onClick={() => setInspectTraceId(b.sampleTraceId)}
                        className="ledger-btn-secondary"
                      >
                        Inspect trace
                      </button>
                    ) : null}
                    <Link
                      to={{ page: 'budgets' }}
                      className={cn(linkClass, 'text-body whitespace-nowrap')}
                    >
                      Review cap
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
            {runawayBursts.length > 4 ? (
              <button
                type="button"
                onClick={() => setShowAllBursts((v) => !v)}
                className={cn(linkClass, 'mt-3 text-small')}
              >
                {showAllBursts
                  ? 'Show fewer bursts'
                  : `Show all ${Math.min(runawayBursts.length, 12)} flagged bursts`}
              </button>
            ) : null}
          </>
        )}
      </Section>

      {/* Spend anomalies quick view (links cleanly to Inbox) */}
      <Section
        title="Unusual spend events"
        hint="Daily spikes and hourly bursts compared against recent rolling baselines."
        action={
          <div className="flex flex-wrap items-center gap-3">
            <Link to={{ page: 'inbox', params: { kind: 'spend' } }} className={linkClass}>
              Open in Inbox
            </Link>
            <div
              role="group"
              aria-label="Filter unusual spend events"
              className="inline-flex rounded-lg border border-line bg-well p-0.5 text-small"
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
              data-testid="btn-run-anomaly-check"
              disabled={checkingAnomalies}
              onClick={() => void loadAnomalies(true)}
              className="ledger-btn-secondary"
            >
              <RefreshCw
                className={cn('size-3.5 text-plot', checkingAnomalies && 'animate-spin')}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              {checkingAnomalies ? 'Checking…' : 'Run check'}
            </button>
          </div>
        }
        className="border-t border-line pt-6"
        testId="savings-anomalies-section"
      >
        {anomalyError ? (
          <LoadError
            what="Unusual spend events"
            detail={anomalyError}
            onRetry={() => void loadAnomalies(false)}
          />
        ) : loadingAnomalies && anomalies.length === 0 ? (
          <div className="space-y-3 py-2">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : anomalies.length === 0 ? (
          <EmptyNote
            title={
              !hasRequests
                ? 'No unusual spend recorded'
                : anomalyFilter === 'open'
                  ? 'No open unusual spend events'
                  : 'No unusual spend events recorded'
            }
            body="Unusual daily spikes and hourly bursts are checked automatically every hour, or you can run a check now."
          />
        ) : (
          <>
            <ul className="divide-y divide-line border-t border-line">
              {anomalies.map((anomaly) => {
                const isBusy = updatingAnomalyId === anomaly.anomalyId;
                const ratio =
                  anomaly.baselineUsd > 0 ? anomaly.observedUsd / anomaly.baselineUsd : null;
                return (
                  <li
                    key={anomaly.anomalyId}
                    data-testid={`anomaly-row-${anomaly.anomalyId}`}
                    className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                        <span className="text-body font-semibold text-ink">
                          {anomaly.scopeName}
                        </span>
                        <span
                          className={cn(
                            'text-caption font-medium',
                            anomaly.severity === 'critical'
                              ? 'text-status-blocked'
                              : 'text-status-alert',
                          )}
                        >
                          {anomaly.severity === 'critical' ? 'High' : 'Watch'}
                        </span>
                        <span className="text-small text-muted">
                          {anomaly.anomalyType === 'hourly_runaway'
                            ? 'Hourly burst'
                            : 'Daily spike'}
                        </span>
                        {anomaly.status !== 'open' ? (
                          <span className="text-small text-muted">
                            · {anomalyStatusLabel(anomaly.status)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 font-mono-tabular text-small text-mid">
                        {describeAnomalyTime(anomaly, efficiency.timezone)}:{' '}
                        <strong className="font-semibold text-ink">
                          {fmtTable(anomaly.observedUsd)}
                        </strong>{' '}
                        compared with usual{' '}
                        <strong className="font-medium text-ink">
                          {fmtTable(anomaly.baselineUsd)}
                        </strong>
                        {ratio !== null ? ` (${ratio.toFixed(1)}× typical)` : ''}
                      </p>
                    </div>

                    {canTriageAnomalies &&
                    (anomaly.status === 'open' || anomaly.status === 'acked') ? (
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {anomaly.status === 'open' ? (
                          <button
                            type="button"
                            data-testid={`anomaly-ack-${anomaly.anomalyId}`}
                            disabled={isBusy}
                            onClick={() => void handleUpdateAnomalyStatus(anomaly, 'acked')}
                            className="ledger-btn-secondary"
                          >
                            Acknowledge
                          </button>
                        ) : null}
                        <button
                          type="button"
                          data-testid={`anomaly-resolve-${anomaly.anomalyId}`}
                          disabled={isBusy}
                          onClick={() => void handleUpdateAnomalyStatus(anomaly, 'resolved')}
                          className="ledger-btn-secondary"
                        >
                          Resolve
                        </button>
                        <button
                          type="button"
                          data-testid={`anomaly-fp-${anomaly.anomalyId}`}
                          disabled={isBusy}
                          onClick={() =>
                            void handleUpdateAnomalyStatus(anomaly, 'false_positive')
                          }
                          className="ledger-btn-secondary"
                        >
                          Not an issue
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {anomalyTotal > ANOMALIES_PER_PAGE ? (
              <div className="mt-4">
                <PaginationBar
                  page={anomalyPage}
                  pageSize={ANOMALIES_PER_PAGE}
                  total={anomalyTotal}
                  totalPages={Math.ceil(anomalyTotal / ANOMALIES_PER_PAGE)}
                  itemLabel="events"
                  onPageChange={(page) => setAnomalyPaging({ listKey: anomalyListKey, page })}
                />
              </div>
            ) : null}
          </>
        )}
      </Section>

      <TraceWaterfallDrawer traceId={inspectTraceId} onClose={() => setInspectTraceId(null)} />
    </div>
  );
}
