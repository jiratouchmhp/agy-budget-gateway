import { useEffect, useState } from 'react';
import { describeHealth, isLocalSetup, type HealthTone, type UsageTimeRange } from '@agy/shared';
import { Check, FlaskConical, OctagonAlert, RefreshCw, TriangleAlert, type LucideIcon } from 'lucide-react';
import { getOpsHealthSummary } from '../api/client';
import { getDeepDiveReliability } from '../api/deepDive';
import { getSeries } from '../api/series';
import { ConnectionsCard, KeyWarningsCard } from '../components/health/ConnectionCards';
import { ReliabilityBreakdownCard } from '../components/health/ReliabilityBreakdownCard';
import { AvailabilityBudgetCard, GatewayLatencyStackCard } from '../components/health/ReliabilityDeepDiveCards';
import { RequestPathCard } from '../components/health/RequestPathCard';
import { ServicesCard } from '../components/health/ServicesCard';
import { HoursCard, ResultsCard, resultsFromSeries, resultsFromSummary, totalOf } from '../components/health/TrafficCards';
import { formatComponentDetail, serviceInfo } from '../components/health/healthText';
import { formatHumanDateTime } from '../components/finops/finopsFormat';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { Segmented } from '../components/ui/KpiTabs';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useLoad } from '../components/ui/useLoad';
import { useRoute } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';

const OUTLOOK_ICON: Record<HealthTone, LucideIcon> = { good: Check, warn: TriangleAlert, bad: OctagonAlert, blue: FlaskConical };

export type HealthWindowId = '1d' | '7d' | '30d';

const HEALTH_WINDOWS: ReadonlyArray<{ id: HealthWindowId; label: string; title: string; phrase: string }> = [
  { id: '1d', label: '24h', title: 'Last 24 hours', phrase: 'last 24 hours' },
  { id: '7d', label: '7d', title: 'Last 7 days', phrase: 'last 7 days' },
  { id: '30d', label: '30d', title: 'Last 30 days', phrase: 'last 30 days' },
];

export const AUTO_REFRESH_MS = 30_000;

/**
 * Runs `onTick` every `intervalMs` only while the tab is visible, skips ticks while hidden, and
 * fires once (resetting the interval) when the tab returns to `visible`.
 */
export function subscribeVisibleInterval(intervalMs: number, onTick: () => void): () => void {
  let timer: number | undefined;
  const startTimer = () => {
    window.clearInterval(timer);
    timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      onTick();
    }, intervalMs);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      onTick();
      startTimer();
    }
  };
  startTimer();
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

export function parseHealthWindow(raw: string | undefined): HealthWindowId {
  if (raw === '7d' || raw === '30d') return raw;
  return '1d';
}

export function filterHealthComponentsForPosture<T extends { id: string }>(
  components: readonly T[],
  modelGardenMaasOnly: boolean,
): T[] {
  return modelGardenMaasOnly
    ? components.filter((c) => c.id !== 'provider_credentials')
    : [...components];
}

export function SystemHealthPage() {
  const { can, capabilities, role, buId, tree } = useSession();
  const { route, setParams } = useRoute();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const windowId = parseHealthWindow(route.params.range);
  const windowMeta = HEALTH_WINDOWS.find((w) => w.id === windowId) ?? HEALTH_WINDOWS[0];

  // "Run checks" asks the services again. Otherwise an answer from the last half minute is good enough.
  const [round, setRound] = useState(0);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [autoTick, setAutoTick] = useState(0);

  useEffect(() => {
    if (!autoRefresh) return;
    return subscribeVisibleInterval(AUTO_REFRESH_MS, () => setAutoTick((n) => n + 1));
  }, [autoRefresh]);

  const isUnit = role === 'bu_admin';
  const canLoadReliability = can.canViewSystemHealth && role !== 'developer';

  const summaryLoad = useLoad(
    canLoadReliability ? `checks:${round}:${autoTick}` : null,
    () => getOpsHealthSummary(round > 0),
    'Could not complete health checks.',
    true,
  );
  const outcomesLoad = useLoad(
    canLoadReliability
      ? `outcomes:${windowId}:${round}:${autoTick}:${role ?? 'anon'}:${isUnit ? (buId ?? '') : 'org'}`
      : null,
    (signal) =>
      getSeries(
        [windowId === '1d' ? 'outcomes_by_hour' : 'outcomes_by_day'],
        {
          range: windowId as UsageTimeRange,
          ...(isUnit && buId ? { scopeType: 'bu', scopeId: buId } : {}),
        },
        signal,
      ),
    `Could not load ${windowMeta.phrase} request history.`,
    true,
  );
  const reliabilityLoad = useLoad(
    canLoadReliability
      ? `reliability:${windowId}:${round}:${autoTick}:${role ?? 'anon'}:${isUnit ? (buId ?? '') : 'org'}`
      : null,
    (signal) =>
      getDeepDiveReliability(
        {
          range: windowId as UsageTimeRange,
          sloTargetPct: 99.9,
          ...(isUnit && buId ? { scopeType: 'bu', scopeId: buId } : {}),
        },
        { signal },
      ),
    'Could not load reliability metrics.',
    true,
  );

  const summary = summaryLoad.data;
  const timeZone = tree?.organizations[0]?.policy.resetTimezone || 'UTC';
  const checking = summaryLoad.loading;

  // A business unit admin sees the outcomes and reliability metrics of their own business unit, while checks are for the whole organization.
  const where = isUnit ? ' (business unit)' : '';
  const outcomes =
    windowId === '1d'
      ? (outcomesLoad.data?.outcomesByHour ?? null)
      : (outcomesLoad.data?.outcomesByDay ?? null);
  const outcomesError =
    outcomesLoad.error ??
    (outcomesLoad.data && !outcomes ? `Could not load ${windowMeta.phrase} request history.` : null);
  const overall24h = summary
    ? windowId === '1d' && outcomes && !isUnit
      ? resultsFromSeries(outcomes)
      : resultsFromSummary(summary.slo24h)
    : null;
  const requests24h = overall24h ? totalOf(overall24h) : 0;
  const windowResults = outcomes
    ? resultsFromSeries(outcomes)
    : outcomesError && windowId === '1d'
      ? overall24h
      : null;
  const windowRequests = windowResults
    ? totalOf(windowResults)
    : windowId === '1d'
      ? requests24h
      : (reliabilityLoad.data?.summary.totalRequests ?? 0);
  const showTrafficCharts = windowRequests > 0 || (outcomesLoad.loading && !outcomes);

  const visibleComponents = summary
    ? filterHealthComponentsForPosture(summary.components, modelGardenMaasOnly)
    : [];
  const isLocal = summary ? isLocalSetup(visibleComponents) : false;
  const answer =
    summary && overall24h
      ? describeHealth({
          checks: visibleComponents,
          labelOf: (id) => serviceInfo({ id, label: visibleComponents.find((c) => c.id === id)?.label }).label,
          detailOf: (check) => {
            const comp = visibleComponents.find((c) => c.id === check.id);
            return comp ? formatComponentDetail(comp, timeZone) : check.detail;
          },
          expiredKeys: modelGardenMaasOnly
            ? 0
            : (summary.expiringCredentials ?? []).filter((c) => c.expired).length,
          requests: requests24h,
          failed: overall24h.failed,
        })
      : null;
  const aboutService = answer && visibleComponents.some((c) => c.id === answer.about) ? answer.about : null;
  const openService = (id: string | null) => setParams({ item: id ?? undefined }, { replace: id === null });

  return (
    <div className="space-y-[18px]" data-testid="system-health-page">
      <PageBar
        title="System health"
        note={summary ? `Checked ${formatHumanDateTime(summary.generatedAt, timeZone)}` : undefined}
        actions={
          <>
            <Segmented
              label="Availability time window"
              testId="health-window-switcher"
              value={windowId}
              onChange={(next) => setParams({ range: next === '1d' ? undefined : next }, { replace: true })}
              options={HEALTH_WINDOWS.map((w) => ({ id: w.id, label: w.label, testId: `health-window-${w.id}` }))}
            />
            <button
              type="button"
              aria-pressed={autoRefresh}
              data-testid="health-auto-refresh-toggle"
              onClick={() => setAutoRefresh((v) => !v)}
              className={cn(
                'inline-flex min-h-9 items-center gap-1.5 rounded-[10px] border px-3 text-small font-medium transition-colors',
                autoRefresh
                  ? 'border-plot bg-accent-subtle text-plot'
                  : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'size-2 rounded-full',
                  autoRefresh ? 'animate-pulse bg-[var(--good-fill)]' : 'bg-line-strong',
                )}
              />
              <RefreshCw className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              Auto-refresh 30s
            </button>
          </>
        }
      />

      {summaryLoad.error ? (
        <LoadError what="System health" detail={summaryLoad.error} onRetry={summaryLoad.reload} />
      ) : !summary || !answer ? (
        <div className="space-y-[18px]" aria-busy="true">
          <Skeleton className="h-12 w-full max-w-xl" />
          <Skeleton className="h-[186px] w-full rounded-2xl" />
          <div className="grid gap-[18px] lg:grid-cols-3">
            <Skeleton className="h-[310px] w-full rounded-2xl" />
            <Skeleton className="h-[310px] w-full rounded-2xl lg:col-span-2" />
          </div>
        </div>
      ) : (
        <>
          <Outlook
            testId="health-summary-statement"
            icon={OUTLOOK_ICON[answer.tone]}
            tone={answer.tone}
            title={answer.title}
            detail={answer.detail}
            action={
              aboutService ? (
                <button type="button" onClick={() => openService(aboutService)} className="ledger-btn-secondary">
                  View remediation
                </button>
              ) : undefined
            }
          />

          <Grid>
            <RequestPathCard summary={summary} requests={requests24h} isLocal={isLocal} checking={checking} onRunChecks={() => setRound((n) => n + 1)} />
            <KeyWarningsCard summary={summary} timeZone={timeZone} />

            {canLoadReliability ? (
              <>
                <AvailabilityBudgetCard
                  reliability={reliabilityLoad.data}
                  loading={reliabilityLoad.loading}
                  error={reliabilityLoad.error}
                  onRetry={reliabilityLoad.reload}
                  windowLabel={windowMeta.phrase}
                  where={where}
                />
                <GatewayLatencyStackCard
                  reliability={reliabilityLoad.data}
                  loading={reliabilityLoad.loading}
                  error={reliabilityLoad.error}
                  onRetry={reliabilityLoad.reload}
                  windowLabel={windowMeta.phrase}
                  where={where}
                />
              </>
            ) : null}

            {showTrafficCharts ? (
              <>
                <ResultsCard
                  results={windowResults}
                  where={where}
                  windowLabel={windowMeta.phrase}
                  windowChip={windowMeta.label}
                />
                <HoursCard
                  hours={outcomes}
                  timeZone={timeZone}
                  where={where}
                  granularity={windowId === '1d' ? 'hour' : 'day'}
                  windowTitle={windowMeta.title}
                  windowLabel={windowMeta.phrase}
                  error={outcomesError}
                  onRetry={outcomesLoad.reload}
                  canInspect={can.canViewFinopsAndToolAudit}
                />
              </>
            ) : (
              <Card span={7} wide label={windowMeta.title}>
                <EmptyArt scene="chart" title={`No requests in the ${windowMeta.phrase}`} detail="Request outcomes and latency metrics appear here once model traffic is recorded." />
              </Card>
            )}
            <ConnectionsCard summary={summary} span={showTrafficCharts ? 12 : 5} />

            {canLoadReliability ? (
              <ReliabilityBreakdownCard
                reliability={reliabilityLoad.data}
                loading={reliabilityLoad.loading}
                error={reliabilityLoad.error}
                onRetry={reliabilityLoad.reload}
                windowLabel={windowMeta.phrase}
                where={where}
              />
            ) : null}

            <ServicesCard components={visibleComponents} isLocal={isLocal} timeZone={timeZone} openId={route.params.item ?? null} onOpen={openService} />
          </Grid>
        </>
      )}
    </div>
  );
}
