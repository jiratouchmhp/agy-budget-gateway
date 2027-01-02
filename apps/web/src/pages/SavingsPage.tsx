import { getSeries } from '../api/series';
import {
  getFinOpsEfficiency,
  getUsageAnalytics,
  listCommitments,
} from '../api/client';
import { getTelemetryUnavailableState } from '../components/costs/costsUtils';
import { UsageUnavailableBanner } from '../components/costs/parts';
import { SavingsOpportunitiesView } from '../components/savings/SavingsOpportunitiesView';
import { SavingsPlannerView } from '../components/savings/SavingsPlannerView';
import { useRequest } from '../components/finops/useRequest';
import { Card, Grid } from '../components/ui/Card';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import { usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function SavingsPage() {
  const { route } = useRoute();
  const { access, role, treeError, reloadTree } = useSession();
  const scope = useScope();
  const period = usePeriod();
  const views = allowedViews('savings', access);
  const view = resolveActiveView(route, views, 'opportunities');

  const query = {
    scopeType: scope?.scopeType,
    scopeId: scope?.scopeId,
    range: period.month ? undefined : period.isCustomRange ? ('custom' as const) : period.range,
    month: period.month ?? undefined,
    from: period.isCustomRange ? (period.from ?? undefined) : undefined,
    to: period.isCustomRange ? (period.to ?? undefined) : undefined,
  };
  const key = scope ? JSON.stringify(query) : null;
  const opportunities = view === 'opportunities';
  const canReadCommitments =
    role === null || role === 'org_admin' || role === 'bu_admin' || role === 'finops_viewer';

  // Both views use the efficiency report. Supporting queries load only for the active tab.
  const efficiency = useRequest(key, (signal) => getFinOpsEfficiency(query, { signal }));
  const usage = useRequest(opportunities ? key : null, (signal) =>
    getUsageAnalytics({ ...query, childPageSize: 1 }, { signal }),
  );
  const lengths = useRequest(opportunities ? key : null, (signal) =>
    getSeries(['prompt_lengths'], query, signal),
  );
  const commitments = useRequest(
    !opportunities && scope && canReadCommitments ? 'active-commitments' : null,
    (signal) => listCommitments({ status: 'active' }, { signal }),
  );

  const data = efficiency.data;
  const effHealth = getTelemetryUnavailableState(data);
  const usageHealth = getTelemetryUnavailableState(usage.data);
  const safeUsage = usageHealth.unavailable
    ? { ...usage, data: null, error: usageHealth.detail }
    : usage;
  const scopeLabel = scope?.scopeType === 'user' ? (data?.scope.scopeName ?? scope.label) : scope?.label;

  return (
    <div className="space-y-[18px]" data-testid="savings-page">
      <PageBar title="Savings" scope="all" scopeLabel={scopeLabel} />
      <PersonScopeBanner personName={scopeLabel} />
      <ViewTabs page="savings" views={views} active={view} params={route.params} />

      {!scope && treeError ? (
        <LoadError what="Organization hierarchy" detail={treeError} onRetry={() => void reloadTree()} />
      ) : data && effHealth.unavailable ? (
        <div className="space-y-[18px]">
          {efficiency.error ? (
            <LoadError what="Latest savings figures" detail={efficiency.error} onRetry={efficiency.reload} />
          ) : null}
          <UsageUnavailableBanner
            title={effHealth.title}
            detail={effHealth.detail}
            onRetry={() => {
              efficiency.reload();
              usage.reload();
            }}
            testId="savings-usage-unavailable"
          />
        </div>
      ) : data ? (
        <div className="space-y-[18px]">
          {efficiency.error ? (
            <LoadError what="Latest savings figures" detail={efficiency.error} onRetry={efficiency.reload} />
          ) : null}
          <div
            aria-busy={efficiency.loading}
            className={
              efficiency.loading || efficiency.error
                ? 'space-y-[18px] opacity-60 transition-opacity'
                : 'space-y-[18px] transition-opacity'
            }
          >
            {effHealth.partial ? (
              <UsageUnavailableBanner
                title={effHealth.title}
                detail={effHealth.detail}
                onRetry={efficiency.reload}
                testId="savings-usage-degraded"
              />
            ) : null}
            {view === 'plan' ? (
              <SavingsPlannerView
                key={`${data.scope.scopeId}:${data.range}:${data.month ?? ''}:${query.from ?? ''}:${query.to ?? ''}`}
                efficiency={data}
                commitments={commitments}
                onPolicyApplied={efficiency.reload}
              />
            ) : (
              <SavingsOpportunitiesView
                efficiency={data}
                usage={safeUsage}
                lengths={lengths}
              />
            )}
          </div>
        </div>
      ) : efficiency.error ? (
        <LoadError what="Savings" detail={efficiency.error} onRetry={efficiency.reload} />
      ) : (
        <Grid>
          {[7, 5, 4, 4, 4].map((span, i) => (
            <Card key={i} span={span as 4 | 5 | 7} label="Loading">
              <Skeleton className={i < 2 ? 'h-[272px] w-full' : 'h-[236px] w-full'} />
            </Card>
          ))}
        </Grid>
      )}
    </div>
  );
}
