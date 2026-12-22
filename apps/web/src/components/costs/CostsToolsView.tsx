import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ModelCatalogEntry,
  ToolCategory,
  ToolExecutionStatus,
  ToolTelemetrySource,
  ToolUsageEvent,
} from '@agy/shared';
import { Search, X } from 'lucide-react';
import { getToolLogsPage } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatDateTime, formatLatency, formatTokens } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { StatusTag } from '../StatusTag';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import {
  TOOL_CATEGORY_OPTIONS,
  TOOL_SOURCE_OPTIONS,
  TOOL_STATUS_OPTIONS,
  buildModelNameLookup,
  buildTreeNameLookups,
  computePeriodIsoBounds,
  describeToolStatus,
  formatClientSurfaceLabel,
  formatToolCategoryLabel,
  formatToolSourceLabel,
  getTodayUtcYmd,
  resolveModelDisplayName,
} from './costsUtils';

interface CostsToolsViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  models: readonly ModelCatalogEntry[];
}

const VALID_CATEGORIES = new Set<string>(TOOL_CATEGORY_OPTIONS.map((o) => o.value).filter(Boolean));
const VALID_STATUSES = new Set<string>(TOOL_STATUS_OPTIONS.map((o) => o.value).filter(Boolean));
const VALID_SOURCES = new Set<string>(TOOL_SOURCE_OPTIONS.map((o) => o.value).filter(Boolean));

export function CostsToolsView({ scope, period, models }: CostsToolsViewProps) {
  const { route, setParams } = useRoute();
  const { tree } = useSession();

  const urlQ = route.params.q ?? '';
  const categoryFilter = (
    route.params.kind && VALID_CATEGORIES.has(route.params.kind) ? route.params.kind : ''
  ) as '' | ToolCategory;
  const statusFilter = (
    route.params.status && VALID_STATUSES.has(route.params.status) ? route.params.status : ''
  ) as '' | ToolExecutionStatus;
  const sourceFilter = (
    route.params.source && VALID_SOURCES.has(route.params.source) ? route.params.source : ''
  ) as '' | ToolTelemetrySource;
  const selectedTraceId = route.params.item ?? null;

  const [searchInput, setSearchInput] = useState(urlQ);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const debounceRef = useRef<number | null>(null);

  const [items, setItems] = useState<ToolUsageEvent[]>([]);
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

  useEffect(() => {
    setPage(1);
  }, [buId, teamId, userId, fromIso, toIso, categoryFilter, statusFilter, sourceFilter, urlQ]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    getToolLogsPage({
      buId,
      teamId,
      userId,
      from: fromIso,
      to: toIso,
      toolCategory: categoryFilter || undefined,
      status: statusFilter || undefined,
      telemetrySource: sourceFilter || undefined,
      search: urlQ || undefined,
      page,
      pageSize,
    })
      .then((res) => {
        if (!active) return;
        setItems(res.items);
        setTotal(res.total);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load tool calls');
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
    categoryFilter,
    statusFilter,
    sourceFilter,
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

  const hasFilters = Boolean(urlQ || categoryFilter || statusFilter || sourceFilter);

  const clearAllFilters = useCallback(() => {
    setSearchInput('');
    setParams(
      { q: undefined, kind: undefined, status: undefined, source: undefined },
      { replace: true },
    );
  }, [setParams]);

  if (loading && items.length === 0) {
    return (
      <div className="space-y-4" aria-busy="true">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  if (error && items.length === 0) {
    return (
      <LoadError
        what="Tool calls"
        detail={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />
    );
  }

  return (
    <div className="space-y-4" data-testid="costs-tools">
      {error ? (
        <LoadError
          what="Latest tool calls"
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
              data-testid="costs-tools-search"
              aria-label="Search tool calls by tool name, MCP server, or email"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search tool, MCP, or email…"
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
            aria-label="Filter by tool category"
            data-testid="costs-tools-category-filter"
            value={categoryFilter}
            onChange={(e) =>
              setParams({ kind: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            {TOOL_CATEGORY_OPTIONS.map((opt) => (
              <option key={opt.value || 'all'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by tool result"
            data-testid="costs-tools-status-filter"
            value={statusFilter}
            onChange={(e) =>
              setParams({ status: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            {TOOL_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value || 'all'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by capture source"
            data-testid="costs-tools-source-filter"
            value={sourceFilter}
            onChange={(e) =>
              setParams({ source: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            {TOOL_SOURCE_OPTIONS.map((opt) => (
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
          {total === 0
            ? 'No tool calls'
            : `${total.toLocaleString('en-US')} ${total === 1 ? 'tool call' : 'tool calls'}`}
        </p>
      </div>

      {/* Tool calls table */}
      {items.length === 0 ? (
        <EmptyNote
          title={hasFilters ? 'No tool calls match these filters' : 'No tool calls yet'}
          body={
            hasFilters
              ? 'Try widening the period or clearing a filter.'
              : 'Tool calls appear here once people run agent workflows that read files, run terminal commands, or call MCP servers. File paths, commands, and output are never stored.'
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
            <table className="w-full min-w-[840px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Time</th>
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Tool</th>
                  <th scope="col" className="ledger-th">Source</th>
                  <th scope="col" className="ledger-th">Result</th>
                  <th scope="col" className="ledger-th text-right">Duration</th>
                  <th scope="col" className="ledger-th text-right">Size</th>
                  <th scope="col" className="ledger-th text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((ev) => {
                  const statusSpec = describeToolStatus(ev.status);
                  const teamLabel = teamNames.get(ev.teamId) ?? buNames.get(ev.buId);
                  const surfaceLabel = `${formatClientSurfaceLabel(ev.clientSurface)}${ev.clientVersion ? ` ${ev.clientVersion}` : ''}`;
                  const personMeta = [teamLabel, surfaceLabel].filter(Boolean).join(' · ');
                  const modelLabel = ev.servedModel
                    ? resolveModelDisplayName(ev.servedModel, modelNames)
                    : null;
                  const sizeLabel = ev.resultEstTokens
                    ? `${formatTokens(ev.resultEstTokens)} tokens`
                    : ev.toolSchemaEstTokens
                      ? `${formatTokens(ev.toolSchemaEstTokens)} schema`
                      : ev.argBytes
                        ? `${ev.argBytes.toLocaleString('en-US')} bytes`
                        : 'Not measured';

                  return (
                    <tr
                      key={ev.eventId}
                      data-testid={`costs-tool-row-${ev.eventId}`}
                      onClick={() => {
                        if (ev.traceId) openTrace(ev.traceId);
                      }}
                      className={
                        ev.traceId
                          ? 'cursor-pointer transition-colors hover:bg-surface-hover'
                          : 'hover:bg-surface-hover/50'
                      }
                    >
                      <td className="px-3.5 py-3 font-mono-tabular text-small text-muted whitespace-nowrap">
                        {formatDateTime(ev.eventTs)}
                      </td>
                      <td className="px-3.5 py-3">
                        <p
                          title={ev.userEmail}
                          className="max-w-[220px] truncate text-body font-medium text-ink"
                        >
                          {ev.userEmail}
                        </p>
                        <p className="mt-0.5 text-caption text-muted">
                          {personMeta}
                        </p>
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="font-code text-small font-semibold text-ink">
                            {ev.toolName}
                          </span>
                          <span className="text-caption text-muted">
                            {formatToolCategoryLabel(ev.toolCategory)}
                          </span>
                        </div>
                        {ev.mcpServer || modelLabel ? (
                          <p className="mt-0.5 text-caption text-muted">
                            {[ev.mcpServer ? `MCP: ${ev.mcpServer}` : null, modelLabel]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        {formatToolSourceLabel(ev.telemetrySource)}
                      </td>
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        {statusSpec.isAbnormal ? (
                          <StatusTag label={statusSpec.label} tone={statusSpec.tone} />
                        ) : (
                          <span className="text-small text-mid">{statusSpec.label}</span>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {ev.durationMs !== null ? formatLatency(ev.durationMs) : 'Not measured'}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-small text-mid whitespace-nowrap">
                        {sizeLabel}
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        {ev.traceId ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openTrace(ev.traceId!);
                            }}
                            className="ledger-btn-secondary h-9 sm:h-8 px-2.5 py-1 text-small"
                          >
                            Timeline
                          </button>
                        ) : (
                          <span className="text-caption text-muted">No trace</span>
                        )}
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
              itemLabel="tool calls"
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
