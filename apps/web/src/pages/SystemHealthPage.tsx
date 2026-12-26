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
import { HoursCard, RequestTimeCard, ResultsCard, resultsFromSeries, resultsFromSummary, totalOf } from '../components/health/TrafficCards';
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

const HEALTH_WINDOWS: ReadonlyArray<{ id: HealthWindowId; label: string; phrase: string }> = [
  { id: '1d', label: '24h', phrase: 'last 24 hours' },
  { id: '7d', label: '7d', phrase: 'last 7 days' },
  { id: '30d', label: '30d', phrase: 'last 30 days' },
];

const AUTO_REFRESH_MS = 30_000;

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
    const timer = window.setInterval(() => {
      setAutoTick((n) => n + 1);
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh]);

  const isUnit = role === 'bu_admin';
  const canLoadReliability = can.canViewSystemHealth && role !== 'developer';

  const summaryLoad = useLoad(
    canLoadReliability ? `checks:${round}:${autoTick}` : null,
    () => getOpsHealthSummary(round > 0),
    'Could not complete health checks.',
    true,
  );
  const hoursLoad = useLoad(
    canLoadReliability ? `hours:${round}:${autoTick}` : null,
    (signal) => getSeries(['outcomes_by_hour'], { range: '1d' }, signal),
    'Could not load 24-hour request history.',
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

  // A business unit admin sees the hours and reliability metrics of their own business unit, while checks are for the whole organization.
  const where = isUnit ? ' (business unit)' : '';
  const hours = hoursLoad.data?.outcomesByHour ?? null;
  const hoursError = hoursLoad.error ?? (hoursLoad.data && !hours ? 'Could not load 24-hour request history.' : null);
  const overall = summary ? (hours && !isUnit ? resultsFromSeries(hours) : resultsFromSummary(summary.slo24h)) : null;
  const results = hours ? resultsFromSeries(hours) : hoursError ? overall : null;
  const requests = overall ? totalOf(overall) : 0;

  const visibleComponents = summary
    ? filterHealthComponentsForPosture(summary.components, modelGardenMaasOnly)
    : [];
  const isLocal = summary ? isLocalSetup(visibleComponents) : false;
  const answer =
    summary && overall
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
          requests,
          failed: overall.failed,
        })
      : null;
  const aboutService = answer && visibleComponents.some((c) => c.id === answer.about) ? answer.about : null;
  const openService = (id: string | null) => setParams({ item: id ?? undefined }, { replace: id === null });

  return (
    <div className="space-y-5" data-testid="system-health-page">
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
            <RequestPathCard summary={summary} requests={requests} isLocal={isLocal} checking={checking} onRunChecks={() => setRound((n) => n + 1)} />
            {!modelGardenMaasOnly ? <KeyWarningsCard summary={summary} timeZone={timeZone} /> : null}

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

            {requests > 0 ? (
              <>
                <ResultsCard results={results} where={where} />
                <HoursCard
                  hours={hours}
                  timeZone={timeZone}
                  where={where}
                  error={hoursError}
                  onRetry={hoursLoad.reload}
                  canInspect={can.canViewFinopsAndToolAudit}
                />
                <RequestTimeCard slo={summary.slo24h} hours={hours} timeZone={timeZone} />
              </>
            ) : (
              <Card span={7} wide label="Last 24 hours">
                <EmptyArt title="No requests in the last 24 hours" detail="Request outcomes and latency metrics appear here once model traffic is recorded." />
              </Card>
            )}
            <ConnectionsCard summary={summary} />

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
