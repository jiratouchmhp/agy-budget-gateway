import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  normalizeClientSurface,
  type ModelCatalogEntry,
  type ToolCategory,
  type ToolExecutionStatus,
  type ToolTelemetrySource,
  type ToolUsageEvent,
} from '@agy/shared';
import { getToolLogsPage } from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatDateTime, formatLatency } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Card, Grid } from '../ui/Card';
import { IconTile } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { SearchableSelect } from '../ui/SearchableSelect';
import { Table, Th } from '../ui/Table';
import { formatCount } from '../viz';
import { ToolCharts, toolIcon } from './ToolCharts';
import {
  TOOL_CATEGORY_OPTIONS,
  TOOL_SOURCE_OPTIONS,
  TOOL_STATUS_OPTIONS,
  buildClientSurfaceFilterOptions,
  buildModelNameLookup,
  buildTreeNameLookups,
  computePeriodIsoBounds,
  describeToolStatus,
  formatClientSurfaceLabel,
  formatTokenCount,
  formatToolCategoryLabel,
  formatToolSourceLabel,
  getTodayUtcYmd,
  resolveModelDisplayName,
} from './costsUtils';
import { useAddressSearch } from './hooks';
import { FilterSelect, ResultChip, SearchBox } from './parts';

interface CostsToolsViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  models: readonly ModelCatalogEntry[];
}

const VALID_CATEGORIES = new Set<string>(TOOL_CATEGORY_OPTIONS.map((o) => o.value).filter(Boolean));
const VALID_STATUSES = new Set<string>(TOOL_STATUS_OPTIONS.map((o) => o.value).filter(Boolean));
const VALID_SOURCES = new Set<string>(TOOL_SOURCE_OPTIONS.map((o) => o.value).filter(Boolean));
const CLIENT_FILTER_FETCH_LIMIT = 200;

export function CostsToolsView({ scope, period, models }: CostsToolsViewProps) {
  const { route, setParams } = useRoute();
  const { tree, capabilities } = useSession();

  const urlQ = route.params.q ?? '';
  const appFilter = route.params.app ? normalizeClientSurface(route.params.app) : '';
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

  const [search, onSearch] = useAddressSearch();
  const [pageSize, setPageSize] = useState(25);

  const [items, setItems] = useState<ToolUsageEvent[]>([]);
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

  const appOptions = useMemo(
    () =>
      buildClientSurfaceFilterOptions([
        appFilter || null,
        ...items.map((ev) => ev.clientSurface),
      ]),
    [appFilter, items],
  );

  const buId = scope.scopeType === 'bu' ? scope.scopeId : undefined;
  const teamId = scope.scopeType === 'team' ? scope.scopeId : undefined;
  const userId = scope.scopeType === 'user' ? scope.scopeId : undefined;
  const hasClientFilter = appFilter !== '';

  // A new selection starts again at the first page, without asking for a page that is not wanted.
  const selection = [buId, teamId, userId, fromIso, toIso, categoryFilter, statusFilter, sourceFilter, appFilter, urlQ].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;
  const setPage = (next: number) => setPaging({ selection, page: next });

  const requestPage = hasClientFilter ? 1 : page;
  const requestPageSize = hasClientFilter ? CLIENT_FILTER_FETCH_LIMIT : pageSize;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    getToolLogsPage(
      {
        buId,
        teamId,
        userId,
        from: fromIso,
        to: toIso,
        toolCategory: categoryFilter || undefined,
        status: statusFilter || undefined,
        telemetrySource: sourceFilter || undefined,
        search: urlQ || undefined,
        page: requestPage,
        pageSize: requestPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setItems(res.items);
        setTotal(res.total);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load tool calls');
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
    categoryFilter,
    statusFilter,
    sourceFilter,
    urlQ,
    requestPage,
    requestPageSize,
    reloadTick,
  ]);

  const filteredItems = useMemo(() => {
    if (!hasClientFilter) return items;
    return items.filter((ev) => normalizeClientSurface(ev.clientSurface) === appFilter);
  }, [items, hasClientFilter, appFilter]);

  const visibleItems = useMemo(() => {
    if (!hasClientFilter) return filteredItems;
    const start = (page - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, hasClientFilter, page, pageSize]);

  const effectiveTotal = hasClientFilter ? filteredItems.length : total;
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

  const hasFilters = Boolean(urlQ || categoryFilter || statusFilter || sourceFilter || appFilter);

  // One empty picture says enough, so the charts stay away until there is something to draw.
  const nothingYet = !loading && !error && !hasFilters && total === 0;
  const clearAllFilters = () =>
    setParams({ q: undefined, kind: undefined, status: undefined, source: undefined, app: undefined }, { replace: true });
  const retry = () => setReloadTick((n) => n + 1);

  return (
    <div className="space-y-[18px]" data-testid="costs-tools">
      <Grid>
        {nothingYet ? null : (
          <ToolCharts
            scope={scope}
            period={period}
            wait={loading && items.length === 0 && !error}
            clientSurface={appFilter || undefined}
            recentEvents={filteredItems}
            onSearchServer={(server) => setParams({ q: server }, { replace: true })}
            onOpenTrace={openTrace}
          />
        )}

        <Card span={12} flush label="Tool calls" className={cn('transition-opacity duration-200', loading && items.length > 0 && 'opacity-70')}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
            <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
              <SearchBox
                testId="costs-tools-search"
                label="Search tool calls by tool name, MCP server, or email"
                placeholder="Search tool, MCP, or email…"
                value={search}
                onChange={onSearch}
              />
              <FilterSelect
                testId="costs-tools-category-filter"
                label="Filter by tool category"
                value={categoryFilter}
                options={TOOL_CATEGORY_OPTIONS}
                onChange={(v) => setParams({ kind: v || undefined }, { replace: true })}
              />
              <FilterSelect
                testId="costs-tools-status-filter"
                label="Filter by tool result"
                value={statusFilter}
                options={TOOL_STATUS_OPTIONS}
                onChange={(v) => setParams({ status: v || undefined }, { replace: true })}
              />
              <FilterSelect
                testId="costs-tools-source-filter"
                label="Filter by capture source"
                value={sourceFilter}
                options={TOOL_SOURCE_OPTIONS}
                onChange={(v) => setParams({ source: v || undefined }, { replace: true })}
              />
              <SearchableSelect
                testId="costs-tools-app-filter"
                ariaLabel="Filter by client app"
                value={appFilter}
                options={appOptions}
                onChange={(v) => setParams({ app: v || undefined }, { replace: true })}
                placeholder="All apps"
                searchPlaceholder="Search apps..."
                className="w-full sm:w-[164px]"
              />
              {hasFilters ? (
                <button type="button" onClick={clearAllFilters} className="ledger-btn-secondary">
                  Clear filters
                </button>
              ) : null}
            </div>
            {loading && items.length === 0 ? null : (
              <p className="font-mono-tabular text-small text-mid">
                <b className="font-semibold text-ink">{formatCount(effectiveTotal)}</b>{' '}
                {effectiveTotal === 1 ? 'tool call' : 'tool calls'}
                {hasClientFilter && total > CLIENT_FILTER_FETCH_LIMIT ? (
                  <span className="text-caption text-muted"> (in latest {CLIENT_FILTER_FETCH_LIMIT})</span>
                ) : null}
              </p>
            )}
          </div>

          {error ? (
            <div className="px-[18px] pb-4">
              <LoadError what="Tool calls" detail={error} onRetry={retry} />
            </div>
          ) : null}
          {loading && items.length === 0 ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-96 w-full" />
            </div>
          ) : visibleItems.length === 0 ? (
            error ? null : (
              <EmptyArt
                scene={hasFilters ? 'search' : 'list'}
                title={hasFilters ? 'No tool calls match these filters' : 'No tool calls yet'}
                detail={hasFilters ? undefined : 'They appear once agents read files, run commands or call MCP servers. File paths, commands and output are never stored.'}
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
              label="Tool calls"
              minWidth={840}
              className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
              footer={
                effectiveTotal > pageSize || effectivePage > 1 ? (
                  <PaginationBar
                    page={effectivePage}
                    pageSize={pageSize}
                    total={effectiveTotal}
                    totalPages={effectiveTotalPages}
                    itemLabel="tool calls"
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
                  <Th>Tool</Th>
                  <Th className="max-[1379px]:hidden">Source</Th>
                  <Th>Outcome</Th>
                  <Th align="right">Duration</Th>
                  <Th align="right">Size</Th>
                  <Th align="right">Trace</Th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.map((ev) => {
                  const result = describeToolStatus(ev.status);
                  const app = `${formatClientSurfaceLabel(ev.clientSurface)}${ev.clientVersion ? ` ${ev.clientVersion}` : ''}`;
                  const meta = [teamNames.get(ev.teamId) ?? buNames.get(ev.buId), app].filter(Boolean).join(' · ');
                  const sourceLabel = formatToolSourceLabel(ev.telemetrySource);
                  const detail = [formatToolCategoryLabel(ev.toolCategory), ev.mcpServer || null, ev.servedModel ? resolveModelDisplayName(ev.servedModel, modelNames) : null]
                    .filter(Boolean)
                    .join(' · ');
                  const detailWithSource = [detail, sourceLabel].filter(Boolean).join(' · ');
                  const size = ev.resultEstTokens
                    ? `${formatTokenCount(ev.resultEstTokens)} tok`
                    : ev.toolSchemaEstTokens
                      ? `${formatTokenCount(ev.toolSchemaEstTokens)} schema`
                      : ev.argBytes
                        ? `${ev.argBytes.toLocaleString('en-US')} B`
                        : '—';
                  return (
                    <tr
                      key={ev.eventId}
                      data-testid={`costs-tool-row-${ev.eventId}`}
                      onClick={() => ev.traceId && openTrace(ev.traceId)}
                      className={ev.traceId ? 'cursor-pointer' : undefined}
                    >
                      <td className="font-mono-tabular whitespace-nowrap text-muted">{formatDateTime(ev.eventTs)}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <Face name={ev.userName || ev.userEmail} />
                          <div className="min-w-0">
                            <p title={ev.userEmail} className="max-w-[155px] truncate font-medium text-ink min-[1400px]:max-w-[190px]">
                              {ev.userName || ev.userEmail}
                            </p>
                            <p title={meta} className="max-w-[155px] truncate text-caption text-muted min-[1400px]:max-w-[190px]">
                              {meta}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <IconTile icon={toolIcon(ev.toolCategory)} size="sm" />
                          <div className="min-w-0">
                            <p title={ev.toolName} className="max-w-[185px] truncate font-code font-semibold text-ink min-[1400px]:max-w-[210px]">
                              {ev.toolName}
                            </p>
                            <p title={detailWithSource} className="max-w-[185px] truncate text-caption text-muted min-[1380px]:hidden">
                              {detailWithSource}
                            </p>
                            <p title={detail} className="hidden max-w-[210px] truncate text-caption text-muted min-[1380px]:block">
                              {detail}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap text-mid max-[1379px]:hidden">{sourceLabel}</td>
                      <td>
                        <ResultChip label={result.label} tone={result.tone} />
                      </td>
                      <td className="text-right font-mono-tabular whitespace-nowrap">{ev.durationMs !== null ? formatLatency(ev.durationMs) : '—'}</td>
                      <td className="text-right font-mono-tabular whitespace-nowrap text-mid">{size}</td>
                      <td className="text-right whitespace-nowrap">
                        {ev.traceId ? (
                          <button
                            type="button"
                            aria-label={`View trace for ${ev.toolName}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              openTrace(ev.traceId!);
                            }}
                            className="ledger-btn-secondary ledger-btn-sm px-2!"
                          >
                            <span className="max-[1379px]:hidden">View trace</span>
                            <span className="min-[1380px]:hidden">Trace</span>
                          </button>
                        ) : (
                          <span className="text-caption text-muted">—</span>
                        )}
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
