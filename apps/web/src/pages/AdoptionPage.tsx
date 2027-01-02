import { useCallback, useEffect, useMemo, useState } from 'react';
import { TOOL_CATEGORY_LABELS, type ToolCategory, type ToolTelemetrySource } from '@agy/shared';
import { Download } from 'lucide-react';
import {
  buildToolAnalyticsExportCsvUrl,
  buildUsageExportCsvUrl,
  getFinOpsEfficiency,
  getToolUsageAnalytics,
  getUsageAnalytics,
  type ToolAnalyticsParams,
  type UsageAnalyticsParams,
} from '../api/client';
import { getDeepDiveCohorts, getToolDeepDiveDiagnostics } from '../api/deepDive';
import { getSeries } from '../api/series';
import type { ActiveWindow } from '../components/adoption/activeWindow';
import { PeopleView } from '../components/adoption/PeopleView';
import { toServerChildSort, type ChildTableSort } from '../components/adoption/ScopeTableCard';
import { ToolsView, type ToolSort } from '../components/adoption/ToolsView';
import { downloadExportFile, getTelemetryUnavailableState } from '../components/costs/costsUtils';
import { ExportErrorBanner, UsageUnavailableBanner } from '../components/costs/parts';
import { getTodayDateKeyInTz } from '../components/finops/finopsFormat';
import { useRequest } from '../components/finops/useRequest';
import { Card, Grid } from '../components/ui/Card';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import { usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export type ChildSort = ChildTableSort;

const SOURCES: readonly string[] = ['gateway_wire', 'client_otlp'] satisfies ToolTelemetrySource[];

export function AdoptionPage() {
  const { route, navigate, setParams } = useRoute();
  const { access, can, role, treeError, reloadTree } = useSession();
  const scope = useScope();
  const period = usePeriod();
  const scopeType = scope?.scopeType;
  const scopeId = scope?.scopeId;
  const range = period.month ? undefined : period.isCustomRange ? ('custom' as const) : period.range;
  const month = period.month ?? undefined;
  const from = period.isCustomRange ? (period.from ?? undefined) : undefined;
  const to = period.isCustomRange ? (period.to ?? undefined) : undefined;
  const views = useMemo(() => allowedViews('adoption', access), [access]);
  const tools = resolveActiveView(route, views, 'people') === 'tools';
  const canDeepDive = can.canViewOrgAndFinops && role !== 'developer';

  // Search and filters live in the address. The order and the page of a table do not.
  const search = route.params.q ?? '';
  const category = route.params.kind && route.params.kind in TOOL_CATEGORY_LABELS ? (route.params.kind as ToolCategory) : 'all';
  const source = route.params.source && SOURCES.includes(route.params.source) ? (route.params.source as ToolTelemetrySource) : 'all';
  const [childSort, setChildSort] = useState<ChildTableSort>('spend_desc');
  const [toolSort, setToolSort] = useState<ToolSort>('invocations_desc');
  const [cohortGranularity, setCohortGranularity] = useState<'week' | 'month'>('week');
  const [seatPriceUsd, setSeatPriceUsd] = useState<number | null>(null);
  const [pageSize, setPageSize] = useState(25);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const handleExport = useCallback(async (url: string, fallbackFilename: string) => {
    setExportError(null);
    setExporting(true);
    try {
      const result = await downloadExportFile(url, fallbackFilename);
      if (!result.ok) setExportError(result.error);
    } finally {
      setExporting(false);
    }
  }, []);
  const listKey = JSON.stringify([tools, scopeType, scopeId, range, month, from, to, search, category, source, childSort, toolSort, pageSize]);
  const [paging, setPaging] = useState({ listKey, page: 1 });
  const page = paging.listKey === listKey ? paging.page : 1;
  const setPage = (next: number) => setPaging({ listKey, page: next });

  // A filter of one view means nothing on the other one.
  useEffect(() => {
    if (!tools && (route.params.kind || route.params.source)) setParams({ kind: undefined, source: undefined });
  }, [tools, route.params.kind, route.params.source, setParams]);

  useEffect(() => {
    setExportError(null);
  }, [listKey]);

  const base = { scopeType, scopeId, range, month, from, to };
  const people = !tools && scopeId ? scopeId : null;
  const group = scopeType === 'user' ? null : people;

  const usageQuery: UsageAnalyticsParams = {
    ...base,
    childSearch: search || undefined,
    childSort: toServerChildSort(childSort),
    childPage: page,
    childPageSize: pageSize,
  };
  const usage = useRequest(people && JSON.stringify(usageQuery), (signal) => getUsageAnalytics(usageQuery, { signal }));
  const efficiency = useRequest(people && JSON.stringify(base), (signal) => getFinOpsEfficiency(base, { signal }));
  const cohorts = useRequest(
    group && canDeepDive ? JSON.stringify([base, cohortGranularity, seatPriceUsd]) : null,
    (signal) =>
      getDeepDiveCohorts(
        {
          ...base,
          granularity: cohortGranularity,
          seatPriceUsd: seatPriceUsd ?? undefined,
        },
        { signal },
      ),
  );

  const lastDay = usage.data?.dailySeries?.[usage.data.dailySeries.length - 1]?.date;
  const isPastPeriod = Boolean(
    usage.data && (lastDay ? lastDay < getTodayDateKeyInTz(usage.data.timezone) : Boolean(month)),
  );

  // Derive 7-day and 28-day active counts from the primary usage payload instead of issuing two redundant full queries.
  // Live rolling 7d/28d counts are hidden for closed historical periods (e.g. a past billing month).
  const last7 = useMemo(() => {
    const a = usage.data?.adoption;
    const count = a?.activeUsers7dCount;
    const total = a?.provisionedUsersCount ?? 0;
    const data: ActiveWindow | null =
      !isPastPeriod && group && typeof count === 'number' && total > 0
        ? { activeUsers: count, people: total, pct: (100 * count) / total }
        : null;
    return { data, loading: usage.loading, error: usage.error, reload: usage.reload };
  }, [isPastPeriod, group, usage.data?.adoption, usage.loading, usage.error, usage.reload]);

  const last28 = useMemo(() => {
    const a = usage.data?.adoption;
    const count = a?.activeUsers28dCount;
    const total = a?.provisionedUsersCount ?? 0;
    const data: ActiveWindow | null =
      !isPastPeriod && group && typeof count === 'number' && total > 0
        ? { activeUsers: count, people: total, pct: (100 * count) / total }
        : null;
    return { data, loading: usage.loading, error: usage.error, reload: usage.reload };
  }, [isPastPeriod, group, usage.data?.adoption, usage.loading, usage.error, usage.reload]);

  const active = efficiency.data?.concentration.activeUsersCount ?? 0;
  const spread = useRequest(group && active > 0 && active < 10 ? JSON.stringify(base) : null, (signal) => getSeries(['people_spread'], base, signal));

  const toolQuery: ToolAnalyticsParams = {
    ...base,
    toolCategory: category,
    telemetrySource: source,
    search: search || undefined,
    sortBy: toolSort,
  };
  const toolKey = tools && scopeId ? JSON.stringify([toolQuery, page, pageSize]) : null;
  const toolUse = useRequest(toolKey, (signal) => getToolUsageAnalytics({ ...toolQuery, page, pageSize }, { signal }));
  const toolDiagnostics = useRequest(
    tools && scopeId && canDeepDive ? JSON.stringify(base) : null,
    (signal) => getToolDeepDiveDiagnostics(base, { signal }),
  );

  const exportItems = useMemo<MenuItem[]>(() => {
    if (!scopeType || !scopeId) return [];
    if (!tools) {
      const usageCsvUrl = buildUsageExportCsvUrl({ scopeType, scopeId, range, month, from, to });
      return [
        {
          id: 'usage-csv',
          label: 'Download adoption CSV',
          hint: 'Spend, active users, and adoption rate by business unit or team',
          disabled: exporting,
          onSelect: () => void handleExport(usageCsvUrl, 'adoption-summary.csv'),
        },
      ];
    }
    const toolsCsvUrl = buildToolAnalyticsExportCsvUrl({
      scopeType,
      scopeId,
      range,
      month,
      from,
      to,
      toolCategory: category,
      telemetrySource: source,
      search: search || undefined,
      sortBy: toolSort,
    });
    const items: MenuItem[] = [
      {
        id: 'tools-csv',
        label: 'Download tools CSV',
        hint: 'Tool calls, error rates, and attributed spend',
        disabled: exporting,
        onSelect: () => void handleExport(toolsCsvUrl, 'tool-usage.csv'),
      },
    ];
    if (can.canViewFinopsAndToolAudit) {
      items.push({
        id: 'open-tool-log',
        label: 'Open tool & MCP logs',
        hint: 'Inspect diagnostics and individual tool calls in Costs',
        onSelect: () => navigate({ page: 'costs', view: 'tools' }),
      });
    }
    return items;
  }, [tools, scopeType, scopeId, range, month, from, to, category, source, search, toolSort, can.canViewFinopsAndToolAudit, navigate, exporting, handleExport]);

  const usageHealth = getTelemetryUnavailableState(usage.data);
  const effHealth = getTelemetryUnavailableState(efficiency.data);
  const toolHealth = getTelemetryUnavailableState(toolUse.data);
  const safeEfficiency = effHealth.unavailable
    ? { ...efficiency, data: null, error: effHealth.detail }
    : efficiency;
  const shown = tools ? toolUse : usage;
  const scopeLabel = scopeType === 'user' ? (usage.data?.scope.scopeName ?? toolUse.data?.scope.scopeName ?? scope?.label) : scope?.label;
  const { q: _q, kind: _kind, source: _source, ...carried } = route.params;

  return (
    <div className="space-y-[18px]" data-testid="adoption-page">
      <PageBar
        title="Adoption and value"
        scope="all"
        scopeLabel={scopeLabel}
        actions={
          exportItems.length > 0 ? (
            <MenuButton
              label="Export"
              leadIcon={Download}
              items={exportItems}
              align="right"
              testId="adoption-export-menu"
            />
          ) : undefined
        }
      />
      <PersonScopeBanner personName={scopeLabel} />
      <ViewTabs page="adoption" views={views} active={tools ? 'tools' : 'people'} params={carried} />

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="adoption-export-error"
        />
      ) : null}

      {!scope && treeError ? (
        <LoadError what="Organization hierarchy" detail={treeError} onRetry={() => void reloadTree()} />
      ) : shown.error && !shown.data ? (
        <LoadError what={tools ? 'Tool usage' : 'Adoption data'} detail={shown.error} onRetry={shown.reload} />
      ) : tools && toolUse.data && toolHealth.unavailable ? (
        <div className="space-y-[18px]">
          {toolUse.error ? (
            <LoadError what="Latest tool usage" detail={toolUse.error} onRetry={toolUse.reload} />
          ) : null}
          <UsageUnavailableBanner
            title={toolHealth.title}
            detail={toolHealth.detail}
            onRetry={toolUse.reload}
            testId="adoption-tools-unavailable"
          />
        </div>
      ) : tools && toolUse.data ? (
        <div className="space-y-[18px]">
          {toolUse.error ? (
            <LoadError what="Latest tool usage" detail={toolUse.error} onRetry={toolUse.reload} />
          ) : null}
          <div
            aria-busy={toolUse.loading}
            className={
              toolUse.loading || toolUse.error
                ? 'space-y-[18px] opacity-60 transition-opacity'
                : 'space-y-[18px] transition-opacity'
            }
          >
            {toolHealth.partial ? (
              <UsageUnavailableBanner
                title={toolHealth.title}
                detail={toolHealth.detail}
                onRetry={toolUse.reload}
                testId="adoption-tools-degraded"
              />
            ) : null}
            <ToolsView
              data={toolUse.data}
              diagnostics={toolDiagnostics}
              category={category}
              source={source}
              search={search}
              onFilter={(next) => setParams(next)}
              sort={toolSort}
              onSort={setToolSort}
              page={page}
              pageSize={pageSize}
              onPage={setPage}
              onPageSize={setPageSize}
            />
          </div>
        </div>
      ) : !tools && usage.data && usageHealth.unavailable ? (
        <div className="space-y-[18px]">
          {usage.error ? (
            <LoadError what="Latest adoption data" detail={usage.error} onRetry={usage.reload} />
          ) : null}
          <UsageUnavailableBanner
            title={usageHealth.title}
            detail={usageHealth.detail}
            onRetry={() => {
              usage.reload();
              efficiency.reload();
            }}
            testId="adoption-usage-unavailable"
          />
        </div>
      ) : !tools && usage.data ? (
        <div className="space-y-[18px]">
          {usage.error ? (
            <LoadError what="Latest adoption data" detail={usage.error} onRetry={usage.reload} />
          ) : null}
          <div
            aria-busy={usage.loading}
            className={
              usage.loading || usage.error
                ? 'space-y-[18px] opacity-60 transition-opacity'
                : 'space-y-[18px] transition-opacity'
            }
          >
            {usageHealth.partial || effHealth.partial ? (
              <UsageUnavailableBanner
                title={usageHealth.partial ? usageHealth.title : effHealth.title}
                detail={usageHealth.partial ? usageHealth.detail : effHealth.detail}
                onRetry={() => {
                  usage.reload();
                  efficiency.reload();
                }}
                testId="adoption-usage-degraded"
              />
            ) : null}
            <PeopleView
              data={usage.data}
              efficiency={safeEfficiency}
              last7={last7}
              last28={last28}
              spread={spread}
              cohorts={cohorts}
              cohortGranularity={cohortGranularity}
              onCohortGranularity={setCohortGranularity}
              seatPriceUsd={seatPriceUsd}
              onSeatPriceChange={setSeatPriceUsd}
              table={{
                search,
                onSearch: (q) => setParams({ q: q || undefined }),
                sort: childSort,
                onSort: setChildSort,
                page,
                pageSize,
                onPage: setPage,
                onPageSize: setPageSize,
              }}
            />
          </div>
        </div>
      ) : (
        <Grid>
          {(tools ? [12, 5, 7] : [4, 8, 5, 7]).map((span, i) => (
            <Card key={i} span={span as 4 | 5 | 7 | 8 | 12} label="Loading">
              <Skeleton className={i < 2 ? 'h-[330px] w-full' : 'h-[240px] w-full'} />
            </Card>
          ))}
        </Grid>
      )}
    </div>
  );
}
