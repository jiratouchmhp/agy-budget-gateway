import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { Download, ListFilter } from 'lucide-react';
import {
  buildExecutiveReportUrl,
  buildFinOpsExportCsvUrl,
  buildTopSpendersCsvUrl,
  buildUsageExportCsvUrl,
  getModels,
} from '../api/client';
import { CostsDeepDiveView } from '../components/costs/CostsDeepDiveView';
import { CostsOverviewView, OverviewSkeleton } from '../components/costs/CostsOverviewView';
import { CostsPeopleView } from '../components/costs/CostsPeopleView';
import { CostsRequestsView } from '../components/costs/CostsRequestsView';
import { CostsToolsView } from '../components/costs/CostsToolsView';
import {
  TELEMETRY_SOURCE_OPTIONS,
  buildProviderFilterOptions,
  computePeriodIsoBounds,
  downloadExportFile,
  formatClientSurfaceLabel,
  getTodayUtcYmd,
  parseProviderFilter,
  parseTelemetrySource,
  providerFilterLabel,
  resolveRequestResultFilter,
  telemetrySourceLabel,
} from '../components/costs/costsUtils';
import { ExportErrorBanner, FilterPill } from '../components/costs/parts';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, ViewTabs } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { PersonScopeBanner } from '../components/ui/PersonScopeBanner';
import { usePeriod, useScope } from '../components/ui/ScopeBar';
import { useRoute } from '../router';
import { allowedViews, resolveActiveView } from '../routes';
import { useSession } from '../session';

export function CostsPage() {
  const { route, navigate, setParams } = useRoute();
  const { access, can, capabilities, treeError, reloadTree } = useSession();
  const scope = useScope();
  const period = usePeriod();
  const views = useMemo(() => {
    const base = allowedViews('costs', access);
    return scope?.scopeType === 'user' ? base.filter((v) => v.id !== 'people') : base;
  }, [access, scope?.scopeType]);
  const view = resolveActiveView(route, views, 'overview');

  const [resolvedScopeName, setResolvedScopeName] = useState<string | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const modelsFetchedRef = useRef(false);

  const handleExport = useCallback(
    async (url: string, fallbackFilename: string, openInNewTab?: boolean) => {
      setExportError(null);
      setExporting(true);
      try {
        const result = await downloadExportFile(url, fallbackFilename, { openInNewTab });
        if (!result.ok) {
          setExportError(result.error);
        }
      } finally {
        setExporting(false);
      }
    },
    [],
  );

  useEffect(() => {
    setExportError(null);
  }, [scope?.scopeType, scope?.scopeId, period.range, period.month, period.from, period.to, view]);

  const handleResolvedScopeName = useCallback((name: string | null) => {
    setResolvedScopeName(name);
  }, []);

  // Reset resolved person label whenever scopeId changes
  useEffect(() => {
    if (scope?.scopeType !== 'user') {
      setResolvedScopeName(null);
    }
  }, [scope?.scopeType, scope?.scopeId]);

  // Redirect away from the redundant People sub-tab when drilled down to a single person.
  useEffect(() => {
    if (scope?.scopeType === 'user' && route.view === 'people') {
      navigate({ page: 'costs', view: 'overview', params: route.params }, { replace: true });
    }
  }, [scope?.scopeType, route.view, route.params, navigate]);

  // Fetch model catalog once so provider filters and model display names stay dynamic.
  useEffect(() => {
    if (view !== 'overview' && view !== 'requests' && view !== 'tools' && view !== 'deep-dive') return;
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

  const providerOptions = useMemo(() => buildProviderFilterOptions(models), [models]);

  const provider =
    view === 'overview' || view === 'deep-dive' ? parseProviderFilter(route.params.kind) : 'all';
  const telemetrySource =
    view === 'overview' || view === 'people'
      ? parseTelemetrySource(route.params.source)
      : 'all';
  const app = view === 'overview' || view === 'deep-dive' ? (route.params.app ?? null) : null;

  const billingCycleStartDay = capabilities.billingCycleStartDay ?? 1;
  const orgTimeZone = capabilities.orgTimeZone ?? 'UTC';
  const todayYmd = useMemo(() => getTodayUtcYmd(orgTimeZone), [orgTimeZone]);
  const requestBounds = useMemo(
    () => computePeriodIsoBounds(period, todayYmd, { billingCycleStartDay, timeZone: orgTimeZone }),
    [period, todayYmd, billingCycleStartDay, orgTimeZone],
  );

  const exportItems = useMemo<MenuItem[]>(() => {
    const scopeType = scope?.scopeType;
    const scopeId = scope?.scopeId;
    const range = period.month ? undefined : period.isCustomRange ? ('custom' as const) : period.range;
    const month = period.month ?? undefined;
    const from = period.isCustomRange ? (period.from ?? undefined) : undefined;
    const to = period.isCustomRange ? (period.to ?? undefined) : undefined;
    const reqFilter = resolveRequestResultFilter(route.params.status);

    const usageCsvUrl = buildUsageExportCsvUrl({
      scopeType,
      scopeId,
      range,
      month,
      from,
      to,
      source: telemetrySource === 'all' ? undefined : telemetrySource,
      provider: provider === 'all' ? undefined : provider,
      clientSurface: app ?? undefined,
    });
    const peopleCsvUrl = buildTopSpendersCsvUrl({
      scopeType,
      scopeId,
      range,
      month,
      from,
      to,
      source: telemetrySource === 'all' ? undefined : telemetrySource,
      search: view === 'people' ? route.params.q || undefined : undefined,
    });
    const items: MenuItem[] = [
      {
        id: 'usage-csv',
        label: 'Usage summary (CSV)',
        hint: 'Daily spend, tokens, and breakdown for this scope',
        disabled: exporting,
        onSelect: () => void handleExport(usageCsvUrl, 'usage-summary.csv'),
      },
      {
        id: 'people-csv',
        label: 'User spend (CSV)',
        hint: 'Users in this scope ranked by spend',
        disabled: exporting,
        onSelect: () => void handleExport(peopleCsvUrl, 'user-spend.csv'),
      },
    ];

    if (can.canViewFinopsAndToolAudit) {
      const requestsCsvUrl = buildFinOpsExportCsvUrl({
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
        userId: scopeType === 'user' ? scopeId : undefined,
        from: requestBounds.from,
        to: requestBounds.to,
        modelId: view === 'requests' ? route.params.kind || undefined : undefined,
        budgetAction: view === 'requests' ? reqFilter.budgetAction : undefined,
        httpStatusClass: view === 'requests' ? reqFilter.httpStatusClass : undefined,
        search: view === 'requests' ? route.params.q || undefined : undefined,
      });
      items.push({
        id: 'requests-csv',
        label: 'Request log (CSV)',
        hint: 'Individual request metadata matching your filters',
        disabled: exporting,
        onSelect: () => void handleExport(requestsCsvUrl, 'request-log.csv'),
      });
    }

    const canOpenExecutiveReport =
      (!access.role ||
        access.role === 'org_admin' ||
        access.role === 'bu_admin' ||
        access.role === 'finops_viewer') &&
      scopeType !== 'user';
    if (canOpenExecutiveReport) {
      const reportUrl = buildExecutiveReportUrl({
        scopeType,
        scopeId,
        range,
        month,
        from,
        to,
        format: 'html',
      });
      items.push({
        id: 'executive-report',
        label: 'Executive report',
        hint: 'Printable summary for leadership review',
        disabled: exporting,
        onSelect: () => void handleExport(reportUrl, 'executive-report.html', true),
      });
    }

    return items;
  }, [
    access.role,
    scope?.scopeType,
    scope?.scopeId,
    period.range,
    period.month,
    period.isCustomRange,
    period.from,
    period.to,
    telemetrySource,
    provider,
    app,
    view,
    route.params.q,
    route.params.kind,
    route.params.status,
    can.canViewFinopsAndToolAudit,
    requestBounds.from,
    requestBounds.to,
    exporting,
    handleExport,
  ]);

  const filterMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (view === 'overview' || view === 'deep-dive') {
      for (const opt of providerOptions) {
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
          label: opt.id === 'all' ? 'All sources' : `Source: ${opt.label}`,
          hint: active ? `Selected · ${opt.hint}` : opt.hint,
          onSelect: () =>
            setParams({ source: opt.id === 'all' ? undefined : opt.id }, { replace: true }),
        });
      }
    }
    return items;
  }, [view, provider, providerOptions, telemetrySource, setParams]);

  const hasMenu = view === 'overview' || view === 'people' || view === 'deep-dive';
  const pills = [
    provider !== 'all' ? (
      <FilterPill
        key="provider"
        name="Provider"
        value={providerFilterLabel(provider)}
        onRemove={() => setParams({ kind: undefined }, { replace: true })}
        testId="costs-filter-pill-provider"
      />
    ) : null,
    app ? (
      <FilterPill
        key="app"
        name="App"
        value={formatClientSurfaceLabel(app)}
        onRemove={() => setParams({ app: undefined }, { replace: true })}
        testId="costs-filter-pill-app"
      />
    ) : null,
    telemetrySource !== 'all' ? (
      <FilterPill
        key="source"
        name="Source"
        value={telemetrySourceLabel(telemetrySource)}
        onRemove={() => setParams({ source: undefined }, { replace: true })}
        testId="costs-filter-pill-source"
      />
    ) : null,
  ].filter(Boolean);

  return (
    <div className="space-y-[18px]" data-testid="costs-page">
      <PageBar
        title="Costs"
        scope="all"
        scopeLabel={resolvedScopeName ?? undefined}
        actions={
          <>
            {hasMenu ? (
              <MenuButton
                label={pills.length > 0 ? `Filters (${pills.length})` : 'Filters'}
                leadIcon={ListFilter}
                items={filterMenuItems}
                align="right"
                testId="costs-filters-menu"
              />
            ) : null}
            <MenuButton label="Export" leadIcon={Download} items={exportItems} align="right" testId="costs-export-menu" />
          </>
        }
      />

      <PersonScopeBanner personName={resolvedScopeName} />

      <ViewTabs
        page="costs"
        views={views}
        active={view}
        params={{
          range: route.params.range,
          from: route.params.from,
          to: route.params.to,
        }}
      />

      {exportError ? (
        <ExportErrorBanner
          message={exportError}
          onDismiss={() => setExportError(null)}
          testId="costs-export-error"
        />
      ) : null}

      {pills.length > 0 ? <div className="flex flex-wrap items-center gap-2">{pills}</div> : null}

      {!scope ? (
        treeError ? (
          <LoadError
            what="Organization hierarchy"
            detail={treeError}
            onRetry={() => void reloadTree()}
          />
        ) : (
          <OverviewSkeleton />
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
      ) : view === 'deep-dive' ? (
        <CostsDeepDiveView
          scope={scope}
          period={period}
          provider={provider}
          app={app}
          models={models}
          onResolvedScopeName={handleResolvedScopeName}
        />
      ) : (
        <CostsOverviewView
          scope={scope}
          period={period}
          provider={provider}
          source={telemetrySource}
          app={app}
          canViewRequests={can.canViewFinopsAndToolAudit}
          onResolvedScopeName={handleResolvedScopeName}
        />
      )}
    </div>
  );
}
