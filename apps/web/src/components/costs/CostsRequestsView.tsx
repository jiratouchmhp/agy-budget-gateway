import { useCallback, useEffect, useMemo, useState } from 'react';
import { normalizeClientSurface, type FinOpsEvent, type ModelCatalogEntry } from '@agy/shared';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatAuthMethodLabel, formatDateTime, formatLatency } from '../../utils/format';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { PaginationBar } from '../PaginationBar';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Face, VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Table, Th } from '../ui/Table';
import { formatCount, formatMoney } from '../viz';
import { RequestCharts } from './RequestCharts';
import {
  REQUEST_RESULT_OPTIONS,
  buildClientSurfaceFilterOptions,
  buildModelNameLookup,
  buildProviderFilterOptions,
  buildTreeNameLookups,
  computePeriodIsoBounds,
  describeRequestResult,
  fetchFinOpsLogsFiltered,
  formatClientSurfaceLabel,
  formatMoneyRequest,
  formatTokenCount,
  getTodayUtcYmd,
  resolveModelDisplayName,
  resolveRequestResultFilter,
} from './costsUtils';
import { useAddressSearch } from './hooks';
import { FilterSelect, ResultChip, SearchBox } from './parts';

type RequestQuickFilter = 'all' | 'over_1usd' | 'over_100k';

const AUTH_METHOD_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'All sign-in' },
  { value: 'phase1_portal', label: 'Static API key' },
  { value: 'phase2_broker', label: 'Secure connection' },
  { value: 'phase2_loopback', label: 'Local sign-in' },
  { value: 'mtls_cert', label: 'Device certificate' },
  { value: 'direct_paygo', label: 'Direct Vertex AI' },
];

const CLIENT_FILTER_FETCH_LIMIT = 200;

function matchesAuthMethodFilter(ev: FinOpsEvent, filter: string): boolean {
  if (!filter) return true;
  const raw = (ev.authMethod ?? '').trim().toLowerCase();
  if (filter === 'phase1_portal') return raw === 'phase1_portal' || raw === 'virtual_key';
  if (filter === 'phase2_broker') return raw === 'phase2_broker' || raw === 'citizen_dpop';
  return raw === filter;
}

interface CostsRequestsViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  models: readonly ModelCatalogEntry[];
}

export function CostsRequestsView({ scope, period, models }: CostsRequestsViewProps) {
  const { route, setParams } = useRoute();
  const { tree, capabilities } = useSession();

  const urlQ = route.params.q ?? '';
  const modelFilter = route.params.kind ?? '';
  const appFilter = route.params.app ? normalizeClientSurface(route.params.app) : '';
  const resultFilter = resolveRequestResultFilter(route.params.status);
  const selectedTraceId = route.params.item ?? null;

  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [authMethodFilter, setAuthMethodFilter] = useState<string>('');
  const [quickFilter, setQuickFilter] = useState<RequestQuickFilter>('all');

  const [search, onSearch] = useAddressSearch();
  const [pageSize, setPageSize] = useState(25);

  const [events, setEvents] = useState<FinOpsEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const billingCycleStartDay = capabilities.billingCycleStartDay ?? 1;
  const orgTimeZone = capabilities.orgTimeZone ?? 'UTC';
  const todayYmd = useMemo(() => getTodayUtcYmd(orgTimeZone), [orgTimeZone]);
  const { from: fromIso, to: toIso } = useMemo(
    () => computePeriodIsoBounds(period, todayYmd, { billingCycleStartDay, timeZone: orgTimeZone }),
    [period, todayYmd, billingCycleStartDay, orgTimeZone],
  );

  const { buNames, teamNames } = useMemo(() => buildTreeNameLookups(tree), [tree]);
  const modelNames = useMemo(() => buildModelNameLookup(models), [models]);
  const providerOptions = useMemo(
    () =>
      buildProviderFilterOptions(models).map((o) => ({
        value: o.id,
        label: o.id === 'all' ? 'All providers' : o.label,
      })),
    [models],
  );

  const eventModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) {
      if (ev.servedModel) ids.add(ev.servedModel);
      if (ev.requestedModel) ids.add(ev.requestedModel);
    }
    return ids;
  }, [events]);
  const sortedModels = useMemo(
    () =>
      models
        .filter((m) => {
          if (providerFilter !== 'all' && m.provider !== providerFilter && m.modelId !== modelFilter) {
            return false;
          }
          return (
            (m.lifecycleStatus ?? 'active') !== 'draft' ||
            m.modelId === modelFilter ||
            eventModelIds.has(m.modelId)
          );
        })
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [models, providerFilter, modelFilter, eventModelIds],
  );

  const appOptions = useMemo(
    () =>
      buildClientSurfaceFilterOptions([
        appFilter || null,
        ...events.map((ev) => ev.clientSurface),
      ]),
    [appFilter, events],
  );
  const modelOptions = useMemo(
    () => [
      { value: '', label: 'All models' },
      ...sortedModels.map((m) => ({
        value: m.modelId,
        label: m.displayName,
        searchText: m.modelId,
      })),
    ],
    [sortedModels],
  );

  const buId = scope.scopeType === 'bu' ? scope.scopeId : undefined;
  const teamId = scope.scopeType === 'team' ? scope.scopeId : undefined;
  const userId = scope.scopeType === 'user' ? scope.scopeId : undefined;
  const budgetAction = resultFilter.budgetAction;
  const httpStatusClass = resultFilter.httpStatusClass;
  const hasClientFilter = quickFilter !== 'all' || authMethodFilter !== '' || appFilter !== '';

  // A new selection starts again at the first page, without asking for a page that is not wanted.
  const selection = [
    buId,
    teamId,
    userId,
    fromIso,
    toIso,
    providerFilter,
    modelFilter,
    appFilter,
    budgetAction,
    httpStatusClass,
    authMethodFilter,
    quickFilter,
    urlQ,
  ].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;
  const setPage = (next: number) => setPaging({ selection, page: next });

  const requestPage = hasClientFilter ? 1 : page;
  const requestLimit = hasClientFilter ? CLIENT_FILTER_FETCH_LIMIT : pageSize;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchFinOpsLogsFiltered(
      {
        buId,
        teamId,
        userId,
        from: fromIso,
        to: toIso,
        provider: providerFilter !== 'all' ? providerFilter : undefined,
        clientSurface: appFilter || undefined,
        modelId: modelFilter || undefined,
        budgetAction,
        httpStatusClass,
        search: urlQ || undefined,
        page: requestPage,
        limit: requestLimit,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setEvents(res.events);
        setTotal(res.total);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load requests');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    buId,
    teamId,
    userId,
    fromIso,
    toIso,
    providerFilter,
    appFilter,
    modelFilter,
    budgetAction,
    httpStatusClass,
    urlQ,
    requestPage,
    requestLimit,
    reloadTick,
  ]);

  const filteredEvents = useMemo(() => {
    if (!hasClientFilter) return events;
    return events.filter((ev) => {
      if (appFilter && normalizeClientSurface(ev.clientSurface) !== appFilter) return false;
      if (!matchesAuthMethodFilter(ev, authMethodFilter)) return false;
      if (quickFilter === 'over_1usd' && ev.estimatedUsd < 1) return false;
      if (quickFilter === 'over_100k') {
        const totalTokens = ev.inputTokens + ev.outputTokens + ev.thinkingTokens;
        if (totalTokens <= 100_000) return false;
      }
      return true;
    });
  }, [events, hasClientFilter, appFilter, authMethodFilter, quickFilter]);

  const visibleEvents = useMemo(() => {
    if (!hasClientFilter) return filteredEvents;
    const start = (page - 1) * pageSize;
    return filteredEvents.slice(start, start + pageSize);
  }, [filteredEvents, hasClientFilter, page, pageSize]);

  const effectiveTotal = hasClientFilter ? filteredEvents.length : total;
  const effectiveTotalPages = Math.max(1, Math.ceil(effectiveTotal / pageSize));
  const effectivePage = Math.min(page, effectiveTotalPages);

  const openTrace = useCallback(
    (traceId: string) => {
      setParams({ item: traceId }, { replace: false });
    },
    [setParams],
  );

  const closeTrace = useCallback(() => {
    setParams({ item: undefined }, { replace: true });
  }, [setParams]);

  const hasFilters = Boolean(
    urlQ ||
      modelFilter ||
      appFilter ||
      resultFilter.value ||
      providerFilter !== 'all' ||
      authMethodFilter ||
      quickFilter !== 'all',
  );

  // One empty picture says enough, so the charts stay away until there is something to draw.
  const nothingYet = !loading && !error && !hasFilters && total === 0;
  const clearAllFilters = () => {
    setProviderFilter('all');
    setAuthMethodFilter('');
    setQuickFilter('all');
    setParams({ q: undefined, kind: undefined, status: undefined, app: undefined }, { replace: true });
  };
  const retry = () => setReloadTick((n) => n + 1);

  return (
    <div className="space-y-[18px]" data-testid="costs-requests">
      <Grid>
        {nothingYet ? null : (
          <RequestCharts
            scope={scope}
            period={period}
            wait={loading && events.length === 0 && !error}
            provider={providerFilter}
            modelId={modelFilter}
            clientSurface={appFilter || undefined}
          />
        )}

        <Card span={12} flush label="Requests" className={cn('transition-opacity duration-200', loading && events.length > 0 && 'opacity-70')}>
          <div className="space-y-2.5 px-[18px] py-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <SearchBox
                testId="costs-requests-search"
                label="Search requests by email, model, or request ID"
                placeholder="Search user, model, or ID"
                value={search}
                onChange={onSearch}
                className="sm:w-60"
              />
              <FilterSelect
                testId="costs-requests-provider-filter"
                label="Filter by provider"
                value={providerFilter}
                options={providerOptions}
                onChange={setProviderFilter}
                className="sm:max-w-[136px]"
              />
              <SearchableSelect
                testId="costs-requests-model-filter"
                ariaLabel="Filter by model"
                value={modelFilter}
                options={modelOptions}
                onChange={(v) => setParams({ kind: v || undefined }, { replace: true })}
                placeholder="All models"
                searchPlaceholder="Search models..."
                className="w-full sm:w-[176px]"
              />
              <SearchableSelect
                testId="costs-requests-app-filter"
                ariaLabel="Filter by client app"
                value={appFilter}
                options={appOptions}
                onChange={(v) => setParams({ app: v || undefined }, { replace: true })}
                placeholder="All apps"
                searchPlaceholder="Search apps..."
                className="w-full sm:w-[164px]"
              />
              <FilterSelect
                testId="costs-requests-result-filter"
                label="Filter by result"
                value={resultFilter.value}
                options={REQUEST_RESULT_OPTIONS}
                onChange={(v) => setParams({ status: v || undefined }, { replace: true })}
                className="sm:max-w-[158px]"
              />
              <FilterSelect
                testId="costs-requests-auth-filter"
                label="Filter by sign-in method"
                value={authMethodFilter}
                options={AUTH_METHOD_OPTIONS}
                onChange={setAuthMethodFilter}
                className="sm:max-w-[148px]"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                {loading && events.length === 0 ? null : (
                  <p className="font-mono-tabular text-small text-mid">
                    <b className="font-semibold text-ink">{formatCount(effectiveTotal)}</b>{' '}
                    {effectiveTotal === 1 ? 'request' : 'requests'}
                    {hasClientFilter && total > CLIENT_FILTER_FETCH_LIMIT ? (
                      <span className="text-caption text-muted"> (in latest {CLIENT_FILTER_FETCH_LIMIT})</span>
                    ) : null}
                  </p>
                )}
                {hasFilters ? (
                  <button type="button" onClick={clearAllFilters} className="text-small font-medium text-plot hover:underline">
                    Clear filters
                  </button>
                ) : null}
              </div>
              <Segmented
                label="Quick request filters"
                testId="costs-requests-quick-filter"
                value={quickFilter}
                onChange={setQuickFilter}
                options={[
                  { id: 'all', label: 'All' },
                  { id: 'over_1usd', label: `>${formatMoney(1)}` },
                  { id: 'over_100k', label: '>100k' },
                ]}
              />
            </div>
          </div>

          {error ? (
            <div className="px-[18px] pb-4">
              <LoadError what="Requests" detail={error} onRetry={retry} />
            </div>
          ) : null}
          {loading && events.length === 0 ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-96 w-full" />
            </div>
          ) : visibleEvents.length === 0 ? (
            error ? null : (
              <EmptyArt
                scene={hasFilters ? 'search' : 'list'}
                title={hasFilters ? 'No requests match these filters' : 'No requests yet'}
                detail={hasFilters ? undefined : 'They appear here as people use AI coding tools. Prompts are never shown on this page.'}
                action={
                  hasFilters ? (
                    <button type="button" onClick={clearAllFilters} className="ledger-btn-secondary">
                      Clear filters
                    </button>
                  ) : undefined
                }
              />
            )
          ) : (
            <Table
              bare
              label="Requests"
              minWidth={840}
              className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
              footer={
                effectiveTotal > pageSize || effectivePage > 1 ? (
                  <PaginationBar
                    page={effectivePage}
                    pageSize={pageSize}
                    total={effectiveTotal}
                    totalPages={effectiveTotalPages}
                    itemLabel="requests"
                    onPageChange={setPage}
                    onPageSizeChange={(next) => {
                      setPageSize(next);
                      setPage(1);
                    }}
                  />
                ) : undefined
              }
            >
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>User</Th>
                  <Th>Model</Th>
                  <Th>Outcome</Th>
                  <Th align="right">Tokens</Th>
                  <Th align="right">Cost</Th>
                  <Th align="right">Latency</Th>
                  <Th align="right">Trace</Th>
                </tr>
              </thead>
              <tbody>
                {visibleEvents.map((ev) => {
                  const result = describeRequestResult(ev);
                  const teamOrBu = teamNames.get(ev.teamId) ?? buNames.get(ev.buId);
                  const surface = formatClientSurfaceLabel(ev.clientSurface);
                  const auth = ev.authMethod ? formatAuthMethodLabel(ev.authMethod) : null;
                  const meta = [teamOrBu, surface].filter(Boolean).join(' · ');
                  const metaTitle = [teamOrBu, surface, auth].filter(Boolean).join(' · ');
                  const served = resolveModelDisplayName(ev.servedModel, modelNames);
                  const requested = resolveModelDisplayName(ev.requestedModel, modelNames);
                  const open = () => openTrace(ev.traceId || ev.requestId);
                  return (
                    <tr key={ev.eventId} data-testid={`costs-request-row-${ev.eventId}`} onClick={open} className="cursor-pointer">
                      <td className="font-mono-tabular whitespace-nowrap text-muted">{formatDateTime(ev.eventTs)}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <Face name={ev.userName || ev.userEmail} />
                          <div className="min-w-0">
                            <p title={ev.userEmail} className="max-w-[165px] truncate font-medium text-ink min-[1400px]:max-w-[210px]">
                              {ev.userName || ev.userEmail}
                            </p>
                            <p title={metaTitle} className="max-w-[165px] truncate text-caption text-muted min-[1400px]:max-w-[210px]">
                              {meta}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <VendorMark provider={inferVendorFromModel(ev.servedModel, ev.provider)} size={22} />
                          <div>
                            {ev.wasDowngraded && requested !== served ? <span className="block text-caption text-muted line-through">{requested}</span> : null}
                            <span className="font-medium whitespace-nowrap text-ink">{served}</span>
                            {ev.toolCallCount && ev.toolCallCount > 0 ? (
                              <span className="block text-caption text-muted">
                                {ev.toolCallCount} {ev.toolCallCount === 1 ? 'tool call' : 'tool calls'}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        <ResultChip label={result.label} tone={result.tone} />
                      </td>
                      <td className="text-right font-mono-tabular whitespace-nowrap">
                        {formatTokenCount(ev.inputTokens + ev.outputTokens + ev.thinkingTokens)}
                        {ev.cachedInputTokens > 0 ? <span className="block text-caption text-muted">{formatTokenCount(ev.cachedInputTokens)} cached</span> : null}
                      </td>
                      <td className="text-right font-mono-tabular font-semibold whitespace-nowrap text-secondary-ink">{formatMoneyRequest(ev.estimatedUsd)}</td>
                      <td className="text-right font-mono-tabular whitespace-nowrap text-mid">{formatLatency(ev.latencyMs)}</td>
                      <td className="text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`view-trace-${ev.eventId}`}
                          aria-label={`View trace for ${ev.userName || ev.userEmail}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            open();
                          }}
                          className="ledger-btn-secondary ledger-btn-sm px-2!"
                        >
                          <span className="max-[1379px]:hidden">View trace</span>
                          <span className="min-[1380px]:hidden">Trace</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>

      <TraceWaterfallDrawer traceId={selectedTraceId} onClose={closeTrace} />
    </div>
  );
}
