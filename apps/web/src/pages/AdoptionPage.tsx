import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DisplayCurrency, ToolCategory, ToolTelemetrySource } from '@agy/shared';
import {
  buildToolAnalyticsExportCsvUrl,
  buildUsageExportCsvUrl,
  getToolUsageAnalytics,
  getUsageAnalytics,
  type ExtendedTokenUsageAnalyticsResponse,
  type ExtendedToolUsageAnalyticsResponse,
} from '../api/client';
import {
  AdoptionPeopleView,
  type ActiveWindowSnapshot,
} from '../components/adoption/AdoptionPeopleView';
import { AdoptionToolsView } from '../components/adoption/AdoptionToolsView';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, PageHeader, Skeleton, ViewTabs } from '../components/ui/Page';
import { ScopeBar, usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

/** Computes an inclusive 28-day UTC date window (`YYYY-MM-DD`). */
function last28DaysWindow(): { from: string; to: string } {
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const fromDate = new Date(now.getTime() - 27 * 86_400_000);
  const from = fromDate.toISOString().slice(0, 10);
  return { from, to };
}

async function fetch28DayUsageSnapshot(
  scopeType: string,
  scopeId: string,
  signal: AbortSignal,
): Promise<ActiveWindowSnapshot | null> {
  const { from, to } = last28DaysWindow();
  const params = new URLSearchParams({
    scopeType,
    scopeId,
    range: 'custom',
    from,
    to,
    childPageSize: '1',
  });
  const res = await fetch(`/api/v1/analytics/usage?${params.toString()}`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) return null;
  const body = (await res.json()) as ExtendedTokenUsageAnalyticsResponse;
  if (!body.adoption) return null;
  return {
    activeUsers: body.adoption.activeUsersCount,
    provisionedUsers: body.adoption.provisionedUsersCount,
    adoptionRatePct: body.adoption.adoptionRatePct,
  };
}

export function AdoptionPage() {
  const { route, navigate } = useRoute();
  const { access, can, capabilities } = useSession();
  const scope = useScope();
  const period = usePeriod();

  const view = activeView(route) ?? 'people';
  const scopeType = scope?.scopeType;
  const scopeId = scope?.scopeId;
  const range = period.range;
  const month = period.month;

  // People view state
  const [usage, setUsage] = useState<ExtendedTokenUsageAnalyticsResponse | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(true);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [active7d, setActive7d] = useState<ActiveWindowSnapshot | null>(null);
  const [active28d, setActive28d] = useState<ActiveWindowSnapshot | null>(null);
  const [windowsLoading, setWindowsLoading] = useState(false);

  const [childSearch, setChildSearch] = useState('');
  const [childSort, setChildSort] = useState<
    'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc'
  >('spend_desc');
  const [childPage, setChildPage] = useState(1);
  const [childPageSize, setChildPageSize] = useState(25);

  // Tools view state
  const [toolsData, setToolsData] = useState<ExtendedToolUsageAnalyticsResponse | null>(null);
  const [loadingTools, setLoadingTools] = useState(true);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [toolCategory, setToolCategory] = useState<'all' | ToolCategory>('all');
  const [toolSource, setToolSource] = useState<'all' | ToolTelemetrySource>('all');
  const [toolSearch, setToolSearch] = useState('');
  const [toolSort, setToolSort] = useState<
    'invocations_desc' | 'spend_desc' | 'error_rate_desc' | 'latency_desc' | 'name_asc'
  >('invocations_desc');
  const [toolPage, setToolPage] = useState(1);
  const [toolPageSize, setToolPageSize] = useState(25);

  const [reloadTick, setReloadTick] = useState(0);

  const displayCurrency: DisplayCurrency = capabilities.displayCurrency ?? 'USD';
  const exchangeRateToUsd =
    typeof capabilities.exchangeRateToUsd === 'number' &&
    Number.isFinite(capabilities.exchangeRateToUsd) &&
    capabilities.exchangeRateToUsd > 0
      ? capabilities.exchangeRateToUsd
      : 1;

  // Reset pagination when scope or period changes.
  useEffect(() => {
    setChildPage(1);
    setToolPage(1);
  }, [scopeType, scopeId, range, month]);

  // People view: main usage analytics (once per visit / filter change).
  useEffect(() => {
    if (view !== 'people' || !scopeType || !scopeId) return;
    const controller = new AbortController();
    setLoadingUsage(true);
    setUsageError(null);
    getUsageAnalytics(
      {
        scopeType,
        scopeId,
        range,
        month: month ?? undefined,
        childSearch: childSearch.trim() || undefined,
        childSort,
        childPage,
        childPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        setUsage(res);
        // Reuse 7d window directly when the main period already IS 7d so we never double-fetch.
        if (range === '7d' && !month && res.adoption) {
          setActive7d({
            activeUsers: res.adoption.activeUsersCount,
            provisionedUsers: res.adoption.provisionedUsersCount,
            adoptionRatePct: res.adoption.adoptionRatePct,
          });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setUsageError(err instanceof Error ? err.message : 'Adoption data could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingUsage(false);
      });
    return () => controller.abort();
  }, [
    view,
    scopeType,
    scopeId,
    range,
    month,
    childSearch,
    childSort,
    childPage,
    childPageSize,
    reloadTick,
  ]);

  // People view: 7-day and 28-day active people snapshots (keyed only on scope, never on pagination).
  useEffect(() => {
    if (view !== 'people' || !scopeType || !scopeId || scopeType === 'user') return;
    const controller = new AbortController();
    setWindowsLoading(true);
    const need7dFetch = !(range === '7d' && !month);

    Promise.all([
      need7dFetch
        ? getUsageAnalytics(
            { scopeType, scopeId, range: '7d', childPageSize: 1 },
            { signal: controller.signal },
          )
            .then((res): ActiveWindowSnapshot | null =>
              res.adoption
                ? {
                    activeUsers: res.adoption.activeUsersCount,
                    provisionedUsers: res.adoption.provisionedUsersCount,
                    adoptionRatePct: res.adoption.adoptionRatePct,
                  }
                : null,
            )
            .catch(() => null)
        : Promise.resolve(null),
      fetch28DayUsageSnapshot(scopeType, scopeId, controller.signal).catch(() => null),
    ])
      .then(([snap7, snap28]) => {
        if (controller.signal.aborted) return;
        if (need7dFetch) setActive7d(snap7);
        setActive28d(snap28);
      })
      .finally(() => {
        if (!controller.signal.aborted) setWindowsLoading(false);
      });

    return () => controller.abort();
  }, [view, scopeType, scopeId, range === '7d' && !month, reloadTick]);

  // Tools view: tool & agent usage analytics (once per visit / filter change).
  useEffect(() => {
    if (view !== 'tools' || !scopeType || !scopeId) return;
    const controller = new AbortController();
    setLoadingTools(true);
    setToolsError(null);
    getToolUsageAnalytics(
      {
        scopeType,
        scopeId,
        range,
        month: month ?? undefined,
        toolCategory,
        telemetrySource: toolSource,
        search: toolSearch.trim() || undefined,
        sortBy: toolSort,
        page: toolPage,
        pageSize: toolPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        setToolsData(res);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setToolsError(err instanceof Error ? err.message : 'Tool usage data could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingTools(false);
      });
    return () => controller.abort();
  }, [
    view,
    scopeType,
    scopeId,
    range,
    month,
    toolCategory,
    toolSource,
    toolSearch,
    toolSort,
    toolPage,
    toolPageSize,
    reloadTick,
  ]);

  const handleRetry = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  const exportItems = useMemo<MenuItem[]>(() => {
    if (!scopeType || !scopeId) return [];
    if (view === 'tools') {
      const items: MenuItem[] = [
        {
          id: 'tools-csv',
          label: 'Download tools CSV',
          hint: 'Tool calls, error rates, and attributed spend',
          href: buildToolAnalyticsExportCsvUrl({
            scopeType,
            scopeId,
            range,
            month: month ?? undefined,
            toolCategory,
            telemetrySource: toolSource,
            search: toolSearch.trim() || undefined,
            sortBy: toolSort,
          }),
        },
      ];
      if (can.canViewFinopsAndToolAudit) {
        items.push({
          id: 'open-tool-log',
          label: 'Open tool call log',
          hint: 'Inspect individual tool calls in Costs',
          onSelect: () => navigate({ page: 'costs', view: 'tools' }),
        });
      }
      return items;
    }

    return [
      {
        id: 'usage-csv',
        label: 'Download adoption CSV',
        hint: 'Spend, active people, and adoption by unit or team',
        href: buildUsageExportCsvUrl({
          scopeType,
          scopeId,
          range,
          month: month ?? undefined,
        }),
      },
    ];
  }, [
    view,
    scopeType,
    scopeId,
    range,
    month,
    toolCategory,
    toolSource,
    toolSearch,
    toolSort,
    can.canViewFinopsAndToolAudit,
    navigate,
  ]);

  const resolvedScopeLabel =
    scope?.scopeType === 'user'
      ? (usage?.scope.scopeName ?? toolsData?.scope.scopeName ?? scope.label)
      : scope?.label;

  return (
    <div className="space-y-6" data-testid="adoption-page">
      <PageHeader
        title="Adoption and value"
        lede="How widely AI coding tools are used across teams, what each active person costs, and which tools people rely on."
        actions={
          exportItems.length > 0 ? (
            <MenuButton label="Export" items={exportItems} testId="adoption-export-menu" />
          ) : undefined
        }
      />
      <ViewTabs
        page="adoption"
        views={allowedViews('adoption', access)}
        active={view}
        params={route.params}
      />
      <ScopeBar periods="all" scopeLabel={resolvedScopeLabel} />

      {view === 'tools' ? (
        !scope || (loadingTools && !toolsData) ? (
          <div className="space-y-6 pt-2">
            <div className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
            <Skeleton className="h-56 w-full" />
          </div>
        ) : toolsError && !toolsData ? (
          <LoadError what="Tool usage" detail={toolsError} onRetry={handleRetry} />
        ) : toolsData ? (
          <AdoptionToolsView
            data={toolsData}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
            categoryFilter={toolCategory}
            onCategoryFilterChange={(cat) => {
              setToolCategory(cat);
              setToolPage(1);
            }}
            sourceFilter={toolSource}
            onSourceFilterChange={(src) => {
              setToolSource(src);
              setToolPage(1);
            }}
            search={toolSearch}
            onSearchChange={(val) => {
              setToolSearch(val);
              setToolPage(1);
            }}
            sortBy={toolSort}
            onSortByChange={(val) => {
              setToolSort(val);
              setToolPage(1);
            }}
            page={toolPage}
            pageSize={toolPageSize}
            onPageChange={setToolPage}
            onPageSizeChange={setToolPageSize}
          />
        ) : null
      ) : !scope || (loadingUsage && !usage) ? (
        <div className="space-y-6 pt-2">
          <div className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : usageError && !usage ? (
        <LoadError what="Adoption and value" detail={usageError} onRetry={handleRetry} />
      ) : usage ? (
        <AdoptionPeopleView
          data={usage}
          active7d={active7d}
          active28d={active28d}
          windowsLoading={windowsLoading}
          periodLabel={period.label}
          displayCurrency={displayCurrency}
          exchangeRateToUsd={exchangeRateToUsd}
          childSearch={childSearch}
          onChildSearchChange={(val) => {
            setChildSearch(val);
            setChildPage(1);
          }}
          childSort={childSort}
          onChildSortChange={(val) => {
            setChildSort(val);
            setChildPage(1);
          }}
          childPage={childPage}
          childPageSize={childPageSize}
          onChildPageChange={setChildPage}
          onChildPageSizeChange={setChildPageSize}
        />
      ) : null}
    </div>
  );
}
