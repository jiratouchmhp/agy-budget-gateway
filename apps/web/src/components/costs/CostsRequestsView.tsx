import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FinOpsEvent, ModelCatalogEntry } from '@agy/shared';
import { Search, X } from 'lucide-react';
import { getFinOpsLogsPage } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import {
  formatAuthMethodLabel,
  formatDateTime,
  formatLatency,
  formatTokens,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import {
  REQUEST_RESULT_OPTIONS,
  buildModelNameLookup,
  buildTreeNameLookups,
  computePeriodIsoBounds,
  describeRequestResult,
  formatClientSurfaceLabel,
  formatMoneyRequest,
  getTodayUtcYmd,
  resolveModelDisplayName,
  resolveRequestResultFilter,
} from './costsUtils';

interface CostsRequestsViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  models: readonly ModelCatalogEntry[];
}

export function CostsRequestsView({ scope, period, models }: CostsRequestsViewProps) {
  const { route, setParams } = useRoute();
  const { tree } = useSession();

  const urlQ = route.params.q ?? '';
  const modelFilter = route.params.kind ?? '';
  const resultFilter = resolveRequestResultFilter(route.params.status);
  const selectedTraceId = route.params.item ?? null;

  const [searchInput, setSearchInput] = useState(urlQ);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const debounceRef = useRef<number | null>(null);

  const [events, setEvents] = useState<FinOpsEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const todayUtcYmd = useMemo(() => getTodayUtcYmd(), []);
  const { from: fromIso, to: toIso } = useMemo(
    () => computePeriodIsoBounds(period, todayUtcYmd),
    [period, todayUtcYmd],
  );

  const { buNames, teamNames } = useMemo(() => buildTreeNameLookups(tree), [tree]);
  const modelNames = useMemo(() => buildModelNameLookup(models), [models]);
  const sortedModels = useMemo(
    () => [...models].sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [models],
  );

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  const buId = scope.scopeType === 'bu' ? scope.scopeId : undefined;
  const teamId = scope.scopeType === 'team' ? scope.scopeId : undefined;
  const userId = scope.scopeType === 'user' ? scope.scopeId : undefined;
  const budgetAction = resultFilter.budgetAction;
  const httpStatusClass = resultFilter.httpStatusClass;

  useEffect(() => {
    setPage(1);
  }, [buId, teamId, userId, fromIso, toIso, modelFilter, budgetAction, httpStatusClass, urlQ]);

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

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 220);
    },
    [setParams],
  );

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

  const clearAllFilters = useCallback(() => {
    setSearchInput('');
    setParams({ q: undefined, kind: undefined, status: undefined }, { replace: true });
  }, [setParams]);

  if (loading && events.length === 0) {
    return (
      <div className="space-y-4" aria-busy="true">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  if (error && events.length === 0) {
    return (
      <LoadError
        what="Requests"
        detail={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />
    );
  }

  return (
    <div className="space-y-4" data-testid="costs-requests">
      {error ? (
        <LoadError
          what="Latest requests"
          detail={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : null}

      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="costs-requests-search"
              aria-label="Search requests by email, model, or request ID"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search email, model, or ID…"
              className="preline-search-soft h-10 sm:h-9 w-full py-1 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            aria-label="Filter by model"
            data-testid="costs-requests-model-filter"
            value={modelFilter}
            onChange={(e) =>
              setParams({ kind: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 max-w-[220px] rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="">All models</option>
            {sortedModels.map((m) => (
              <option key={m.modelId} value={m.modelId}>
                {m.displayName}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by result"
            data-testid="costs-requests-result-filter"
            value={resultFilter.value}
            onChange={(e) =>
              setParams({ status: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            {REQUEST_RESULT_OPTIONS.map((opt) => (
              <option key={opt.value || 'all'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          {hasFilters ? (
            <button
              type="button"
              onClick={clearAllFilters}
              className="ledger-btn-secondary h-10 sm:h-9 px-3 py-1"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <p className="font-mono-tabular text-small text-muted">
          {total.toLocaleString('en-US')} {total === 1 ? 'request' : 'requests'}
        </p>
      </div>

      {/* Requests table */}
      {events.length === 0 ? (
        <EmptyNote
          title={hasFilters ? 'No requests match these filters' : 'No requests yet'}
          body={
            hasFilters
              ? 'Try clearing a filter or selecting a longer period.'
              : 'Requests appear here as people use AI coding tools through the gateway. Prompt contents are never shown on this page.'
          }
          action={
            hasFilters ? (
              <button type="button" onClick={clearAllFilters} className="ledger-btn-secondary">
                Clear filters
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Time</th>
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Model</th>
                  <th scope="col" className="ledger-th">Result</th>
                  <th scope="col" className="ledger-th text-right">Tokens</th>
                  <th scope="col" className="ledger-th text-right">Cost</th>
                  <th scope="col" className="ledger-th text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {events.map((ev) => {
                  const res = describeRequestResult(ev);
                  const teamLabel = teamNames.get(ev.teamId) ?? buNames.get(ev.buId);
                  const surfaceLabel = formatClientSurfaceLabel(ev.clientSurface);
                  const authLabel = ev.authMethod ? formatAuthMethodLabel(ev.authMethod) : null;
                  const metaLine = [teamLabel, surfaceLabel, authLabel]
                    .filter(Boolean)
                    .join(' · ');
                  const servedName = resolveModelDisplayName(ev.servedModel, modelNames);
                  const requestedName = resolveModelDisplayName(ev.requestedModel, modelNames);
                  const totalTokens = ev.inputTokens + ev.outputTokens + ev.thinkingTokens;

                  return (
                    <tr
                      key={ev.eventId}
                      data-testid={`costs-request-row-${ev.eventId}`}
                      onClick={() => openTrace(ev.traceId || ev.requestId)}
                      className="cursor-pointer transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3 font-mono-tabular text-small text-muted whitespace-nowrap">
                        {formatDateTime(ev.eventTs)}
                      </td>
                      <td className="px-3.5 py-3">
                        <p
                          title={ev.userEmail}
                          className="max-w-[230px] truncate text-body font-medium text-ink"
                        >
                          {ev.userEmail}
                        </p>
                        <p className="mt-0.5 text-caption text-muted">
                          {metaLine}
                        </p>
                      </td>
                      <td className="px-3.5 py-3">
                        {ev.wasDowngraded && requestedName !== servedName ? (
                          <div>
                            <span className="block text-caption text-muted line-through">
                              {requestedName}
                            </span>
                            <span className="font-medium text-ink">{servedName}</span>
                          </div>
                        ) : (
                          <span className="font-medium text-ink">{servedName}</span>
                        )}
                        {ev.toolCallCount && ev.toolCallCount > 0 ? (
                          <span className="mt-0.5 block text-caption text-muted">
                            {ev.toolCallCount} {ev.toolCallCount === 1 ? 'tool call' : 'tool calls'}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        {res.isAbnormal ? (
                          <StatusTag label={res.label} tone={res.tone} />
                        ) : (
                          <span className="text-small text-mid">{res.label}</span>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <span className="text-ink">{formatTokens(totalTokens)}</span>
                        {ev.cachedInputTokens > 0 ? (
                          <span className="mt-0.5 block text-caption text-positive">
                            {formatTokens(ev.cachedInputTokens)} cached
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <span className="font-semibold text-ink">
                          {formatMoneyRequest(ev.estimatedUsd)}
                        </span>
                        <span className="mt-0.5 block text-caption text-muted">
                          {formatLatency(ev.latencyMs)}
                        </span>
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          data-testid={`view-trace-${ev.eventId}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            openTrace(ev.traceId || ev.requestId);
                          }}
                          className="ledger-btn-secondary h-9 sm:h-8 px-2.5 py-1 text-small"
                        >
                          Timeline
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {total > pageSize || page > 1 ? (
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
          ) : null}
        </div>
      )}

      <TraceWaterfallDrawer traceId={selectedTraceId} onClose={closeTrace} />
    </div>
  );
}
