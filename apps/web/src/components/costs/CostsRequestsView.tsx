import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FinOpsEvent, ModelCatalogEntry } from '@agy/shared';
import { getFinOpsLogsPage } from '../../api/client';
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
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { Table, Th } from '../ui/Table';
import { formatCount } from '../viz';
import { RequestCharts } from './RequestCharts';
import {
  REQUEST_RESULT_OPTIONS,
  buildModelNameLookup,
  buildTreeNameLookups,
  computePeriodIsoBounds,
  describeRequestResult,
  formatClientSurfaceLabel,
  formatMoneyRequest,
  formatTokenCount,
  getTodayUtcYmd,
  resolveModelDisplayName,
  resolveRequestResultFilter,
} from './costsUtils';
import { useAddressSearch } from './hooks';
import { FilterSelect, ResultChip, SearchBox } from './parts';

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
  const resultFilter = resolveRequestResultFilter(route.params.status);
  const selectedTraceId = route.params.item ?? null;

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
        .filter(
          (m) =>
            (m.lifecycleStatus ?? 'active') !== 'draft' ||
            m.modelId === modelFilter ||
            eventModelIds.has(m.modelId),
        )
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [models, modelFilter, eventModelIds],
  );

  const buId = scope.scopeType === 'bu' ? scope.scopeId : undefined;
  const teamId = scope.scopeType === 'team' ? scope.scopeId : undefined;
  const userId = scope.scopeType === 'user' ? scope.scopeId : undefined;
  const budgetAction = resultFilter.budgetAction;
  const httpStatusClass = resultFilter.httpStatusClass;

  // A new selection starts again at the first page, without asking for a page that is not wanted.
  const selection = [buId, teamId, userId, fromIso, toIso, modelFilter, budgetAction, httpStatusClass, urlQ].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;
  const setPage = (next: number) => setPaging({ selection, page: next });

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    getFinOpsLogsPage({
      buId,
      teamId,
      userId,
      from: fromIso,
      to: toIso,
      modelId: modelFilter || undefined,
      budgetAction,
      httpStatusClass,
      search: urlQ || undefined,
      page,
      limit: pageSize,
    })
      .then((res) => {
        if (!active) return;
        setEvents(res.events);
        setTotal(res.total);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load requests');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    buId,
    teamId,
    userId,
    fromIso,
    toIso,
    modelFilter,
    budgetAction,
    httpStatusClass,
    urlQ,
    page,
    pageSize,
    reloadTick,
  ]);

  const openTrace = useCallback(
    (traceId: string) => {
      setParams({ item: traceId }, { replace: false });
    },
    [setParams],
  );

  const closeTrace = useCallback(() => {
    setParams({ item: undefined }, { replace: true });
  }, [setParams]);

  const hasFilters = Boolean(urlQ || modelFilter || resultFilter.value);

  // One empty picture says enough, so the charts stay away until there is something to draw.
  const nothingYet = !loading && !error && !hasFilters && total === 0;
  const clearAllFilters = () => setParams({ q: undefined, kind: undefined, status: undefined }, { replace: true });
  const retry = () => setReloadTick((n) => n + 1);

  return (
    <div className="space-y-[18px]" data-testid="costs-requests">
      <Grid>
        {nothingYet ? null : <RequestCharts scope={scope} period={period} wait={loading && events.length === 0 && !error} />}

        <Card span={12} flush label="Requests" className={cn('transition-opacity duration-200', loading && events.length > 0 && 'opacity-70')}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
            <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
              <SearchBox
                testId="costs-requests-search"
                label="Search requests by email, model, or request ID"
                placeholder="Search email, model, or ID…"
                value={search}
                onChange={onSearch}
              />
              <FilterSelect
                testId="costs-requests-model-filter"
                label="Filter by model"
                value={modelFilter}
                options={[{ value: '', label: 'All models' }, ...sortedModels.map((m) => ({ value: m.modelId, label: m.displayName }))]}
                onChange={(v) => setParams({ kind: v || undefined }, { replace: true })}
              />
              <FilterSelect
                testId="costs-requests-result-filter"
                label="Filter by result"
                value={resultFilter.value}
                options={REQUEST_RESULT_OPTIONS}
                onChange={(v) => setParams({ status: v || undefined }, { replace: true })}
              />
              {hasFilters ? (
                <button type="button" onClick={clearAllFilters} className="ledger-btn-secondary">
                  Clear filters
                </button>
              ) : null}
            </div>
            {loading && events.length === 0 ? null : (
              <p className="font-mono-tabular text-small text-mid">
                <b className="font-semibold text-ink">{formatCount(total)}</b> {total === 1 ? 'request' : 'requests'}
              </p>
            )}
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
          ) : events.length === 0 ? (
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
              minWidth={900}
              className="[&_td]:px-2.5! [&_th]:px-2.5!"
              footer={
                total > pageSize || page > 1 ? (
                  <PaginationBar
                    page={page}
                    pageSize={pageSize}
                    total={total}
                    totalPages={Math.max(1, Math.ceil(total / pageSize))}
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
                  <Th>Person</Th>
                  <Th>Model</Th>
                  <Th>Result</Th>
                  <Th align="right">Tokens</Th>
                  <Th align="right">Cost</Th>
                  <Th align="right">Time taken</Th>
                  <Th align="right">Details</Th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev) => {
                  const result = describeRequestResult(ev);
                  const meta = [teamNames.get(ev.teamId) ?? buNames.get(ev.buId), formatClientSurfaceLabel(ev.clientSurface), ev.authMethod ? formatAuthMethodLabel(ev.authMethod) : null]
                    .filter(Boolean)
                    .join(' · ');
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
                            <p title={ev.userEmail} className="max-w-[160px] truncate font-medium text-ink">
                              {ev.userName || ev.userEmail}
                            </p>
                            <p title={meta} className="max-w-[160px] truncate text-caption text-muted">
                              {meta}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <VendorMark provider={inferVendorFromModel(ev.servedModel, ev.provider)} />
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
                        {ev.cachedInputTokens > 0 ? <span className="block text-caption text-muted">{formatTokenCount(ev.cachedInputTokens)} from cache</span> : null}
                      </td>
                      <td className="text-right font-mono-tabular font-semibold whitespace-nowrap text-secondary-ink">{formatMoneyRequest(ev.estimatedUsd)}</td>
                      <td className="text-right font-mono-tabular whitespace-nowrap text-mid">{formatLatency(ev.latencyMs)}</td>
                      <td className="text-right">
                        <button
                          type="button"
                          data-testid={`view-trace-${ev.eventId}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            open();
                          }}
                          className="ledger-btn-secondary ledger-btn-sm"
                        >
                          Timeline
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
