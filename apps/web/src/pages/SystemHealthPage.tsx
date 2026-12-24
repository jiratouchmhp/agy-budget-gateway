import { useState } from 'react';
import { describeHealth, isLocalSetup, type HealthTone } from '@agy/shared';
import { Check, FlaskConical, OctagonAlert, TriangleAlert, type LucideIcon } from 'lucide-react';
import { getOpsHealthSummary } from '../api/client';
import { getSeries } from '../api/series';
import { ConnectionsCard, KeyWarningsCard } from '../components/health/ConnectionCards';
import { RequestPathCard } from '../components/health/RequestPathCard';
import { ServicesCard } from '../components/health/ServicesCard';
import { HoursCard, RequestTimeCard, ResultsCard, resultsFromSeries, resultsFromSummary, totalOf } from '../components/health/TrafficCards';
import { formatComponentDetail, serviceInfo } from '../components/health/healthText';
import { formatHumanDateTime } from '../components/finops/finopsFormat';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { LoadError, Skeleton } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { useLoad } from '../components/ui/useLoad';
import { useRoute } from '../router';
import { useSession } from '../session';

const OUTLOOK_ICON: Record<HealthTone, LucideIcon> = { good: Check, warn: TriangleAlert, bad: OctagonAlert, blue: FlaskConical };

export function filterHealthComponentsForPosture<T extends { id: string }>(
  components: readonly T[],
  modelGardenMaasOnly: boolean,
): T[] {
  return modelGardenMaasOnly
    ? components.filter((c) => c.id !== 'provider_credentials')
    : [...components];
}

export function SystemHealthPage() {
  const { can, capabilities, role, tree } = useSession();
  const { route, setParams } = useRoute();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  // "Run checks" asks the services again. Otherwise an answer from the last half minute is good enough.
  const [round, setRound] = useState(0);
  const summaryLoad = useLoad(`checks:${round}`, () => getOpsHealthSummary(round > 0), 'The checks could not be completed.', true);
  const hoursLoad = useLoad(
    `hours:${round}`,
    (signal) => getSeries(['outcomes_by_hour'], { range: '1d' }, signal),
    'The last 24 hours could not be read.',
    true,
  );

  const summary = summaryLoad.data;
  const timeZone = tree?.organizations[0]?.policy.resetTimezone || 'UTC';
  const checking = summaryLoad.loading;

  // A unit admin sees the hours of their own unit, while the checks and times are for the whole organization.
  const isUnit = role === 'bu_admin';
  const where = isUnit ? ', your unit' : '';
  const hours = hoursLoad.data?.outcomesByHour ?? null;
  const hoursError = hoursLoad.error ?? (hoursLoad.data && !hours ? 'The last 24 hours could not be read.' : null);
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
      <PageBar title="System health" note={summary ? `Checked ${formatHumanDateTime(summary.generatedAt, timeZone)}` : undefined} />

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
                  See the next step
                </button>
              ) : undefined
            }
          />

          <Grid>
            <RequestPathCard summary={summary} requests={requests} isLocal={isLocal} checking={checking} onRunChecks={() => setRound((n) => n + 1)} />
            {!modelGardenMaasOnly ? <KeyWarningsCard summary={summary} timeZone={timeZone} /> : null}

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
                <EmptyArt title="No requests in the last 24 hours" detail="Results and response times appear here once people use a model." />
              </Card>
            )}
            <ConnectionsCard summary={summary} />

            <ServicesCard components={visibleComponents} isLocal={isLocal} timeZone={timeZone} openId={route.params.item ?? null} onOpen={openService} />
          </Grid>
        </>
      )}
    </div>
  );
}
