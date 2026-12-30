import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ScopeType, SeriesKind, TelemetrySourceId } from '@agy/shared';
import { ArrowRight, ChevronRight } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link, useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { Grid } from '../ui/Card';
import { LoadError, Skeleton, linkClass } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { DailyActivityCard } from './ActivityCards';
import type { ChildSort } from './BreakdownTables';
import { CostChartCard, parseCostChart, type CostChart } from './CostChartCard';
import { CostsBreakdownTable, type BreakdownTab } from './CostsBreakdownTable';
import { AppsCard, HoursCard, TokenCostCard, VendorsCard, WhoUsedItCard } from './OverviewCards';
import {
  fetchUsageAnalyticsWithPeriod,
  getTelemetryUnavailableState,
  periodQueryParams,
  type ProviderFilter,
} from './costsUtils';
import { useAddressSearch, useSeries, type SeriesFilterOptions } from './hooks';
import { UsageUnavailableBanner } from './parts';
import { isThisMonth, limitsOf } from './periods';

interface CostsOverviewViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  provider: ProviderFilter;
  source: TelemetrySourceId;
  /** Client app the page is narrowed to. */
  app: string | null;
  canViewRequests: boolean;
  onResolvedScopeName: (name: string | null) => void;
}

const TABS: readonly BreakdownTab[] = ['children', 'model', 'surface'];
const SORTS: readonly ChildSort[] = ['spend_desc', 'tokens_desc', 'requests_desc', 'name_asc'];
const CHILDREN_PER_PAGE = 10;

export function OverviewSkeleton() {
  return (
    <div className="space-y-[18px]" aria-busy="true">
      <Skeleton className="h-[500px] w-full rounded-2xl" />
      <div className="grid gap-[18px] lg:grid-cols-[7fr_5fr]">
        <Skeleton className="h-[250px] rounded-2xl" />
        <Skeleton className="h-[250px] rounded-2xl" />
      </div>
    </div>
  );
}

export function CostsOverviewView({ scope, period, provider, source, app, canViewRequests, onResolvedScopeName }: CostsOverviewViewProps) {
  const { route, navigate, setParams } = useRoute();
  const { tree } = useSession();
  const tab = TABS.find((t) => t === route.params.scope) ?? 'children';
  const sort = SORTS.find((s) => s === route.params.action) ?? 'spend_desc';
  const chart = parseCostChart(route.params.chart);
  const query = route.params.q ?? '';
  const [search, onSearch] = useAddressSearch();

  const { scopeType, scopeId } = scope;
  const { range, month, from, to, isCustomRange } = period;
  // A new selection starts again at the first page, without asking for a page that is not wanted.
  const selection = [scopeType, scopeId, range, month, from, to, provider, source, app, query, sort].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;

  const [data, setData] = useState<ExtendedTokenUsageAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchUsageAnalyticsWithPeriod(
      {
        scopeType,
        scopeId,
        ...periodQueryParams(period),
        source: source === 'all' ? undefined : source,
        provider: provider === 'all' ? undefined : provider,
        clientSurface: app ?? undefined,
        childSearch: query || undefined,
        childSort: sort,
        childPage: page,
        childPageSize: CHILDREN_PER_PAGE,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
        // The server gives "Name (email)". The name is enough here.
        onResolvedScopeName(scopeType === 'user' ? res.scope.scopeName.replace(/ \([^()]*@[^()]*\)$/, '') : null);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Please try again.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [scopeType, scopeId, range, month, from, to, isCustomRange, provider, source, app, query, sort, page, attempt, onResolvedScopeName]);

  const telemetry = getTelemetryUnavailableState(data);
  const filtered = provider !== 'all' || source !== 'all' || app !== null;
  const ready = data !== null && data.scope.scopeId === scopeId && !telemetry.unavailable;

  const kinds: SeriesKind[] =
    scopeType === 'user'
      ? ['outcomes_by_day', 'week_hours', 'spend_by_model_day']
      : ['spend_by_child', 'outcomes_by_day', 'week_hours', 'spend_by_model_day'];
  const seriesFilters = useMemo<SeriesFilterOptions>(
    () => ({ provider, clientSurface: app, source }),
    [provider, app, source],
  );
  const extra = useSeries(ready ? kinds : [], scope, period, undefined, seriesFilters);

  const sharedPeriodParams = useMemo(
    () => ({
      scopeType: route.params.scopeType,
      scopeId: route.params.scopeId,
      month: route.params.month,
      range: route.params.range,
      from: route.params.from,
      to: route.params.to,
    }),
    [route.params.scopeType, route.params.scopeId, route.params.month, route.params.range, route.params.from, route.params.to],
  );
  const peopleRoute = useMemo(
    () => ({ page: 'costs' as const, view: 'people', params: { ...sharedPeriodParams, source: route.params.source } }),
    [sharedPeriodParams, route.params.source],
  );
  const deepDiveRoute = useMemo(
    () => ({
      page: 'costs' as const,
      view: 'deep-dive',
      params: { ...sharedPeriodParams, kind: route.params.kind, app: route.params.app },
    }),
    [sharedPeriodParams, route.params.kind, route.params.app],
  );

  const onOpenPeople = useCallback(() => navigate(peopleRoute), [navigate, peopleRoute]);

  const onChart = useCallback((next: CostChart) => setParams({ chart: next === 'cost' ? undefined : next }, { replace: true }), [setParams]);
  const onApp = (next: string) => setParams({ app: next === app ? undefined : next }, { replace: false });
  const onVendor = (next: string) => setParams({ kind: next === provider ? undefined : next }, { replace: false });
  const onOpen = useCallback(
    (nextType: ScopeType, nextId: string) => setParams({ scopeType: nextType, scopeId: nextId, q: undefined, scope: undefined }, { replace: false }),
    [setParams],
  );

  if (!data) {
    return error ? <LoadError what="Cost summary" detail={error} onRetry={retry} /> : <OverviewSkeleton />;
  }

  const limits = limitsOf(tree, scopeId);
  const crumbs = data.scope.breadcrumbs ?? [];
  // A new installation: a handful of requests says more as "who used it" than as lines.
  const small = data.summary.requestCount < 200 && (data.dailySeries ?? []).filter((d) => d.requestCount > 0).length < 5;
  const showWho = small && data.childScopeType !== 'surface' && data.summary.requestCount > 0;
  const hasCap = !filtered && isThisMonth(period) && Boolean(data.scope.effectiveLimitUsd) && !data.scope.monthlyUncapped;

  return (
    <div
      className={cn('space-y-[18px] transition-opacity duration-200', loading && 'opacity-70')}
      aria-busy={loading}
      data-testid="costs-overview"
      data-total-usd={telemetry.unavailable ? undefined : data.summary.totalUsd}
    >
      {error ? <LoadError what="Latest cost summary" detail={error} onRetry={retry} /> : null}

      {!scope.isDefault && crumbs.length > 1 ? (
        <nav aria-label="Scope path" className="flex flex-wrap items-center gap-1.5 text-small text-muted">
          {crumbs.map((c, i) => (
            <span key={`${c.scopeType}-${c.scopeId}`} className="inline-flex items-center gap-1.5">
              {i > 0 ? <ChevronRight className="size-3.5 text-muted" aria-hidden="true" /> : null}
              {i === crumbs.length - 1 ? (
                <span className="font-medium text-ink">{c.scopeName}</span>
              ) : (
                <Link
                  to={{
                    page: 'costs',
                    view: 'overview',
                    params: {
                      scopeType: c.scopeType,
                      scopeId: c.scopeId,
                      month: route.params.month,
                      range: route.params.range,
                      from: route.params.from,
                      to: route.params.to,
                      source: route.params.source,
                      kind: route.params.kind,
                      app: route.params.app,
                      chart: route.params.chart,
                    },
                  }}
                  className={linkClass}
                >
                  {c.scopeName}
                </Link>
              )}
            </span>
          ))}
        </nav>
      ) : null}

      {telemetry.unavailable ? (
        <UsageUnavailableBanner
          title={telemetry.title}
          detail={telemetry.detail}
          onRetry={retry}
          testId="costs-usage-unavailable"
        />
      ) : (
      <>
      {telemetry.partial ? (
        <UsageUnavailableBanner
          title={telemetry.title}
          detail={telemetry.detail}
          onRetry={retry}
          testId="costs-usage-degraded"
        />
      ) : null}
      <Grid>
        <CostChartCard
          data={data}
          period={period}
          filtered={filtered}
          limits={limits}
          chart={chart}
          onChart={onChart}
          extra={extra}
          onClearFilters={() => setParams({ kind: undefined, source: undefined, app: undefined }, { replace: true })}
          onOpenPeople={onOpenPeople}
          peopleLink={
            <Link to={peopleRoute} className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap text-small`}>
              Spend by person
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Link>
          }
          span={showWho ? 8 : 12}
        />
        {showWho ? <WhoUsedItCard data={data} limits={limits} showCap={hasCap} /> : null}
        {data.summary.requestCount > 0 || data.summary.totalUsd > 0 ? (
          <>
            <TokenCostCard summary={data.summary} />
            <AppsCard rows={data.bySurface ?? []} picked={app} onPick={onApp} />
            <HoursCard state={extra} filtered={filtered} hourly={data.hourlySeries ?? []} timezone={data.timezone ?? 'UTC'} />
            <VendorsCard rows={data.byModel ?? []} picked={provider === 'all' ? null : provider} onPick={onVendor} />
          </>
        ) : null}
        <CostsBreakdownTable
          data={data}
          scope={scope}
          period={period}
          filtered={filtered}
          filters={seriesFilters}
          outlook={extra}
          tab={tab}
          onTab={(next) => setParams({ scope: next === 'children' ? undefined : next }, { replace: true })}
          search={search}
          onSearch={onSearch}
          sort={sort}
          onSort={(next) => setParams({ action: next === 'spend_desc' ? undefined : next }, { replace: true })}
          onPage={(next) => setPaging({ selection, page: next })}
          canViewRequests={canViewRequests}
          onOpen={onOpen}
          app={app}
          onApp={onApp}
          deepDiveLink={
            <Link to={deepDiveRoute} className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap text-small`}>
              Repositories &amp; sessions
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </Link>
          }
        />
        <DailyActivityCard data={data} period={period} />
      </Grid>
      </>
      )}
    </div>
  );
}
