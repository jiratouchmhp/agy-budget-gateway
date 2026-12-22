import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { X } from 'lucide-react';
import {
  buildExecutiveReportUrl,
  buildFinOpsExportCsvUrl,
  buildTopSpendersCsvUrl,
  buildUsageExportCsvUrl,
  getModels,
} from '../api/client';
import { CostsOverviewView } from '../components/costs/CostsOverviewView';
import { CostsPeopleView } from '../components/costs/CostsPeopleView';
import { CostsRequestsView } from '../components/costs/CostsRequestsView';
import { CostsToolsView } from '../components/costs/CostsToolsView';
import {
  PROVIDER_FILTER_OPTIONS,
  TELEMETRY_SOURCE_OPTIONS,
  computePeriodIsoBounds,
  getTodayUtcYmd,
  parseProviderFilter,
  parseTelemetrySource,
  providerFilterLabel,
  resolveRequestResultFilter,
  telemetrySourceLabel,
} from '../components/costs/costsUtils';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, PageHeader, Skeleton, ViewTabs } from '../components/ui/Page';
import { ScopeBar, usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { activeView, allowedViews } from '../routes';
import { useSession } from '../session';

export function CostsPage() {
  const { route, setParams } = useRoute();
  const { access, can, treeError, reloadTree } = useSession();
  const scope = useScope();
  const period = usePeriod();
  const view = activeView(route) ?? 'overview';
  const views = useMemo(() => allowedViews('costs', access), [access]);

  const [resolvedScopeName, setResolvedScopeName] = useState<string | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const modelsFetchedRef = useRef(false);

  const handleResolvedScopeName = useCallback((name: string | null) => {
    setResolvedScopeName(name);
  }, []);

  // Reset resolved person label whenever scopeId changes
  useEffect(() => {
    if (scope?.scopeType !== 'user') {
      setResolvedScopeName(null);
    }
  }, [scope?.scopeType, scope?.scopeId]);

  // Fetch model catalog once when entering Requests or Tool calls so models show by display name
  useEffect(() => {
    if (view !== 'requests' && view !== 'tools') return;
    if (modelsFetchedRef.current) return;
    modelsFetchedRef.current = true;
    let active = true;
    getModels()
      .then((list) => {
        if (active) setModels(list);
      })
      .catch(() => {
        // Non-fatal: fallback display-name formatter handles missing catalog
      });
    return () => {
      active = false;
    };
  }, [view]);

  const provider = view === 'overview' ? parseProviderFilter(route.params.kind) : 'all';
  const telemetrySource =
    view === 'overview' || view === 'people'
      ? parseTelemetrySource(route.params.source)
      : 'all';

  const todayUtcYmd = useMemo(() => getTodayUtcYmd(), []);
  const requestBounds = useMemo(
    () => computePeriodIsoBounds(period, todayUtcYmd),
    [period, todayUtcYmd],
  );

  const exportItems = useMemo<MenuItem[]>(() => {
    const scopeType = scope?.scopeType;
    const scopeId = scope?.scopeId;
    const range = period.month ? undefined : period.range;
    const month = period.month ?? undefined;
    const reqFilter = resolveRequestResultFilter(route.params.status);

    const items: MenuItem[] = [
      {
        id: 'usage-csv',
        label: 'Usage summary (CSV)',
        hint: 'Daily spend, tokens, and breakdown for this scope',
        href: buildUsageExportCsvUrl({
          scopeType,
          scopeId,
          range,
          month,
          source: telemetrySource === 'all' ? undefined : telemetrySource,
          provider: provider === 'all' ? undefined : provider,
        }),
      },
      {
        id: 'people-csv',
        label: 'People spend (CSV)',
        hint: 'Everyone in this scope ranked by spend',
        href: buildTopSpendersCsvUrl({
          scopeType,
          scopeId,
          range,
          month,
          source: telemetrySource === 'all' ? undefined : telemetrySource,
          search: view === 'people' ? route.params.q || undefined : undefined,
        }),
      },
    ];

    if (can.canViewFinopsAndToolAudit) {
      items.push({
        id: 'requests-csv',
        label: 'Requests log (CSV)',
        hint: 'Individual request metadata matching your filters',
        href: buildFinOpsExportCsvUrl({
          buId: scopeType === 'bu' ? scopeId : undefined,
          teamId: scopeType === 'team' ? scopeId : undefined,
          userId: scopeType === 'user' ? scopeId : undefined,
          from: requestBounds.from,
          to: requestBounds.to,
          modelId: view === 'requests' ? route.params.kind || undefined : undefined,
          budgetAction: view === 'requests' ? reqFilter.budgetAction : undefined,
          httpStatusClass: view === 'requests' ? reqFilter.httpStatusClass : undefined,
          search: view === 'requests' ? route.params.q || undefined : undefined,
        }),
      });
    }

    const canOpenExecutiveReport =
      (!access.role ||
        access.role === 'org_admin' ||
        access.role === 'bu_admin' ||
        access.role === 'finops_viewer') &&
      scopeType !== 'user';
    if (canOpenExecutiveReport) {
      items.push({
        id: 'executive-report',
        label: 'Executive report',
        hint: 'Printable summary for leadership review',
        href: buildExecutiveReportUrl({
          scopeType,
          scopeId,
          range,
          month,
          format: 'html',
        }),
      });
    }

    return items;
  }, [
    access.role,
    scope?.scopeType,
    scope?.scopeId,
    period.range,
    period.month,
    telemetrySource,
    provider,
    view,
    route.params.q,
    route.params.kind,
    route.params.status,
    can.canViewFinopsAndToolAudit,
    requestBounds.from,
    requestBounds.to,
  ]);

  const filterMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (view === 'overview') {
      for (const opt of PROVIDER_FILTER_OPTIONS) {
        const active = provider === opt.id;
        items.push({
          id: `provider-${opt.id}`,
          label: opt.id === 'all' ? 'All providers' : `Provider: ${opt.label}`,
          hint: active ? 'Selected' : undefined,
          onSelect: () =>
            setParams({ kind: opt.id === 'all' ? undefined : opt.id }, { replace: true }),
        });
      }
    }
    if (view === 'overview' || view === 'people') {
      for (const opt of TELEMETRY_SOURCE_OPTIONS) {
        const active = telemetrySource === opt.id;
        items.push({
          id: `source-${opt.id}`,
          label: opt.id === 'all' ? 'All data sources' : `Source: ${opt.label}`,
          hint: active ? `Selected · ${opt.hint}` : opt.hint,
          onSelect: () =>
            setParams({ source: opt.id === 'all' ? undefined : opt.id }, { replace: true }),
        });
      }
    }
    return items;
  }, [view, provider, telemetrySource, setParams]);

  const activeFilterCount =
    (view === 'overview' && provider !== 'all' ? 1 : 0) +
    ((view === 'overview' || view === 'people') && telemetrySource !== 'all' ? 1 : 0);

  return (
    <div className="space-y-6" data-testid="costs-page">
      <PageHeader
        title="Costs"
        actions={
          <MenuButton
            label="Export"
            items={exportItems}
            align="right"
            testId="costs-export-menu"
          />
        }
      />

      <ViewTabs
        page="costs"
        views={views}
        active={view}
        params={{ range: route.params.range }}
      />

      <ScopeBar periods="all" scopeLabel={resolvedScopeName ?? undefined}>
        {view === 'overview' || view === 'people' ? (
          <div className="flex flex-wrap items-center gap-2">
            {view === 'overview' && provider !== 'all' ? (
              <button
                type="button"
                data-testid="costs-filter-pill-provider"
                aria-label={`Remove provider filter ${providerFilterLabel(provider)}`}
                onClick={() => setParams({ kind: undefined }, { replace: true })}
                className="inline-flex min-h-10 sm:min-h-9 items-center gap-1.5 rounded-full border border-accent-border bg-accent-subtle px-3 text-small font-medium text-plot transition-colors hover:bg-blue-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <span>Provider: {providerFilterLabel(provider)}</span>
                <X className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            ) : null}

            {telemetrySource !== 'all' ? (
              <button
                type="button"
                data-testid="costs-filter-pill-source"
                aria-label={`Remove source filter ${telemetrySourceLabel(telemetrySource)}`}
                onClick={() => setParams({ source: undefined }, { replace: true })}
                className="inline-flex min-h-10 sm:min-h-9 items-center gap-1.5 rounded-full border border-accent-border bg-accent-subtle px-3 text-small font-medium text-plot transition-colors hover:bg-blue-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <span>Source: {telemetrySourceLabel(telemetrySource)}</span>
                <X className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              </button>
            ) : null}

            <MenuButton
              label={activeFilterCount > 0 ? `Filters (${activeFilterCount})` : 'Filters'}
              items={filterMenuItems}
              align="right"
              testId="costs-filters-menu"
            />
          </div>
        ) : null}
      </ScopeBar>

      {!scope ? (
        treeError ? (
          <LoadError
            what="Organization structure"
            detail={treeError}
            onRetry={() => void reloadTree()}
          />
        ) : (
          <div className="space-y-6" aria-busy="true">
            <div className="grid grid-cols-2 gap-6 border-y border-line py-5 lg:grid-cols-4">
              <Skeleton className="h-16" />
              <Skeleton className="h-16" />
              <Skeleton className="h-16" />
              <Skeleton className="h-16" />
            </div>
            <Skeleton className="h-64 w-full" />
          </div>
        )
      ) : view === 'people' ? (
        <CostsPeopleView
          scope={scope}
          period={period}
          source={telemetrySource}
          onResolvedScopeName={handleResolvedScopeName}
        />
      ) : view === 'requests' ? (
        <CostsRequestsView scope={scope} period={period} models={models} />
      ) : view === 'tools' ? (
        <CostsToolsView scope={scope} period={period} models={models} />
      ) : (
        <CostsOverviewView
          scope={scope}
          period={period}
          provider={provider}
          source={telemetrySource}
          canViewRequests={can.canViewFinopsAndToolAudit}
          onResolvedScopeName={handleResolvedScopeName}
        />
      )}
    </div>
  );
}
