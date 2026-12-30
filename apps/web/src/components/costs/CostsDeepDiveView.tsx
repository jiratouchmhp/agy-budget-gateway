import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AttributionDimension,
  DeepDiveAttributionResponse,
  DeepDiveGovernanceResponse,
  DeepDiveSessionsResponse,
  FinOpsAnomaly,
  ModelCatalogEntry,
  RunawayBurstEvent,
} from '@agy/shared';
import { getFinOpsEfficiency, listFinOpsAnomalies } from '../../api/client';
import {
  getDeepDiveAttribution,
  getDeepDiveGovernance,
  getDeepDiveSessions,
  getSessionLengths,
} from '../../api/deepDive';
import { useRoute } from '../../router';
import { useRequest } from '../finops/useRequest';
import { AnomalySpendTimelineCard } from '../savings/AnomalySpendTimelineCard';
import { BurstsCard } from '../savings/BurstsCard';
import { UnusualSpendCard } from '../savings/UnusualSpendCard';
import { TraceWaterfallDrawer } from '../TraceWaterfallDrawer';
import { Card, Grid } from '../ui/Card';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import {
  DeepDiveAttributionSection,
  type AttributionSortBy,
} from './DeepDiveAttributionSection';
import { DeepDiveGovernanceSection } from './DeepDiveGovernanceSection';
import {
  DeepDiveSessionsSection,
  type SessionSortBy,
} from './DeepDiveSessionsSection';
import {
  buildModelNameLookup,
  formatWorkflowLabel,
  getTelemetryUnavailableState,
  periodQueryParams,
  type ProviderFilter,
} from './costsUtils';
import { useSeries, type SeriesFilterOptions } from './hooks';
import { FilterPill, UsageUnavailableBanner } from './parts';

interface CostsDeepDiveViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  provider: ProviderFilter;
  app: string | null;
  models: readonly ModelCatalogEntry[];
  onResolvedScopeName: (name: string | null) => void;
}

const TOP_SESSIONS = 50;

export function CostsDeepDiveView({
  scope,
  period,
  provider,
  app,
  models,
  onResolvedScopeName,
}: CostsDeepDiveViewProps) {
  const { route, setParams } = useRoute();
  const selectedTraceId = route.params.item ?? null;
  const modelNames = useMemo(() => buildModelNameLookup(models), [models]);

  // Cross-filters owned by Deep Dive (repo, project, workflow)
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [selectedWorkflow, setSelectedWorkflow] = useState<string | null>(null);

  // Section 1 table controls (debounced search + server pagination)
  const [sessionSearchInput, setSessionSearchInput] = useState('');
  const [sessionSearch, setSessionSearch] = useState('');
  const [sessionSortBy, setSessionSortBy] = useState<SessionSortBy>('totalUsd');
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionPageSize, setSessionPageSize] = useState(15);

  // Section 2 attribution table controls
  const [attrDimension, setAttrDimension] = useState<Extract<AttributionDimension, 'repo' | 'project'>>('repo');
  const [attrSearchInput, setAttrSearchInput] = useState('');
  const [attrSearch, setAttrSearch] = useState('');
  const [attrSortBy, setAttrSortBy] = useState<AttributionSortBy>('totalUsd');
  const [attrPage, setAttrPage] = useState(1);
  const [attrPageSize, setAttrPageSize] = useState(15);

  // Section 5: Anomalies & spend bursts highlight state
  const [highlightedAnomaly, setHighlightedAnomaly] = useState<{
    anomaly: FinOpsAnomaly;
    signal: number;
  } | null>(null);
  const [highlightedBurst, setHighlightedBurst] = useState<{
    key: string;
    signal: number;
  } | null>(null);

  // Debounce local searches so typing never storms the API
  useEffect(() => {
    const t = window.setTimeout(() => {
      setSessionSearch(sessionSearchInput.trim());
      setSessionPage(1);
    }, 220);
    return () => window.clearTimeout(t);
  }, [sessionSearchInput]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setAttrSearch(attrSearchInput.trim());
      setAttrPage(1);
    }, 220);
    return () => window.clearTimeout(t);
  }, [attrSearchInput]);

  const { scopeType, scopeId } = scope;
  const { range, month, from, to, isCustomRange } = period;
  const activeProvider = provider === 'all' ? undefined : provider;

  // Reset pagination whenever shared scope/period/cross-filters change
  useEffect(() => {
    setSessionPage(1);
    setAttrPage(1);
  }, [
    scopeType,
    scopeId,
    range,
    month,
    from,
    to,
    isCustomRange,
    activeProvider,
    app,
    selectedRepo,
    selectedProject,
    selectedWorkflow,
  ]);

  // Shared filter payload for all deep-dive API calls
  const baseParams = useMemo(
    () => ({
      scopeType,
      scopeId,
      ...periodQueryParams(period),
      provider: activeProvider,
      clientSurface: app ?? undefined,
      repoSlug: selectedRepo ?? undefined,
      projectTag: selectedProject ?? undefined,
      workflowType: selectedWorkflow ?? undefined,
    }),
    [
      scopeType,
      scopeId,
      range,
      month,
      from,
      to,
      isCustomRange,
      activeProvider,
      app,
      selectedRepo,
      selectedProject,
      selectedWorkflow,
    ],
  );

  // 1A. Top 50 sessions by spend (KPI strip, sparklines, long-context repos/sessions)
  const [topSessions, setTopSessions] = useState<DeepDiveSessionsResponse | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const [topAttempt, setTopAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setTopError(null);
    getDeepDiveSessions(
      { ...baseParams, sortBy: 'totalUsd', page: 1, pageSize: TOP_SESSIONS },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setTopSessions(res);
        if (scopeType === 'user') {
          onResolvedScopeName(res.scope.scopeName.replace(/ \([^()]*@[^()]*\)$/, ''));
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setTopError(err instanceof Error ? err.message : 'Unable to load sessions.');
        }
      });
    return () => controller.abort();
  }, [baseParams, scopeType, onResolvedScopeName, topAttempt]);

  const lengths = useRequest(JSON.stringify(baseParams), (signal) => getSessionLengths(baseParams, { signal }));

  // 1B. Searchable, server-paginated sessions ledger
  const [tableData, setTableData] = useState<DeepDiveSessionsResponse | null>(null);
  const [tableLoading, setTableLoading] = useState(true);
  const [tableError, setTableError] = useState<string | null>(null);
  const [tableAttempt, setTableAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setTableLoading(true);
    setTableError(null);
    getDeepDiveSessions(
      {
        ...baseParams,
        search: sessionSearch || undefined,
        sortBy: sessionSortBy,
        page: sessionPage,
        pageSize: sessionPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setTableData(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setTableError(err instanceof Error ? err.message : 'Unable to load conversations.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setTableLoading(false);
      });
    return () => controller.abort();
  }, [baseParams, sessionSearch, sessionSortBy, sessionPage, sessionPageSize, tableAttempt]);

  // 2. Attribution (workflow daily trend + searchable repo/project table)
  const [attrData, setAttrData] = useState<DeepDiveAttributionResponse | null>(null);
  const [attrLoading, setAttrLoading] = useState(true);
  const [attrError, setAttrError] = useState<string | null>(null);
  const [attrAttempt, setAttrAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setAttrLoading(true);
    setAttrError(null);
    getDeepDiveAttribution(
      {
        ...baseParams,
        dimension: attrDimension,
        search: attrSearch || undefined,
        sortBy: attrSortBy,
        page: attrPage,
        pageSize: attrPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setAttrData(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setAttrError(err instanceof Error ? err.message : 'Unable to load attribution.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAttrLoading(false);
      });
    return () => controller.abort();
  }, [baseParams, attrDimension, attrSearch, attrSortBy, attrPage, attrPageSize, attrAttempt]);

  // 3 & 4. Governance (downgrade matrix, scope x action, error Pareto, long-context offenders)
  const [govData, setGovData] = useState<DeepDiveGovernanceResponse | null>(null);
  const [govLoading, setGovLoading] = useState(true);
  const [govError, setGovError] = useState<string | null>(null);
  const [govAttempt, setGovAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setGovLoading(true);
    setGovError(null);
    getDeepDiveGovernance(baseParams, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setGovData(res);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setGovError(err instanceof Error ? err.message : 'Unable to load governance analytics.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setGovLoading(false);
      });
    return () => controller.abort();
  }, [baseParams, govAttempt]);

  // 3B. 4-tier prompt-length distribution (`<=100k`, `100k-200k`, `200k-272k`, `>272k`)
  const seriesFilters = useMemo<SeriesFilterOptions>(
    () => ({
      provider: activeProvider,
      clientSurface: app,
      repoSlug: selectedRepo,
      projectTag: selectedProject,
      workflowType: selectedWorkflow,
    }),
    [activeProvider, app, selectedRepo, selectedProject, selectedWorkflow],
  );
  const promptSeries = useSeries(['prompt_lengths'], scope, period, undefined, seriesFilters);

  // 5. Anomalies & spend bursts (daily spend spike timeline, hourly bursts, spend anomalies)
  const efficiencyQuery = useMemo(
    () => ({
      scopeType,
      scopeId,
      ...periodQueryParams({ range, month, from, to, isCustomRange, label: period.label }),
    }),
    [scopeType, scopeId, range, month, from, to, isCustomRange, period.label],
  );
  const efficiency = useRequest(JSON.stringify(efficiencyQuery), (signal) =>
    getFinOpsEfficiency(efficiencyQuery, { signal }),
  );
  const efficiencyHealth = getTelemetryUnavailableState(efficiency.data);
  const anomalies = useRequest(`${scopeType}:${scopeId}`, (signal) =>
    listFinOpsAnomalies({ scopeType, scopeId, status: 'all', limit: 100 }, { signal }),
  );

  const openTrace = useCallback(
    (traceId: string) => setParams({ item: traceId }, { replace: false }),
    [setParams],
  );
  const closeTrace = useCallback(
    () => setParams({ item: undefined }, { replace: true }),
    [setParams],
  );

  const toggleRepo = useCallback((repoSlug: string) => {
    setSelectedRepo((cur) => (cur === repoSlug ? null : repoSlug));
  }, []);
  const toggleProject = useCallback((projectTag: string) => {
    setSelectedProject((cur) => (cur === projectTag ? null : projectTag));
  }, []);
  const toggleWorkflow = useCallback((wf: string) => {
    setSelectedWorkflow((cur) => (cur === wf ? null : wf));
  }, []);

  const hasDeepDiveFilters = Boolean(selectedRepo || selectedProject || selectedWorkflow);

  return (
    <div className="space-y-[18px]" data-testid="costs-deep-dive">
      {hasDeepDiveFilters ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="costs-deep-dive-filter-pills">
          {selectedRepo ? (
            <FilterPill
              name="Repository"
              value={selectedRepo}
              onRemove={() => setSelectedRepo(null)}
              testId="deep-dive-pill-repo"
            />
          ) : null}
          {selectedProject ? (
            <FilterPill
              name="Project"
              value={selectedProject}
              onRemove={() => setSelectedProject(null)}
              testId="deep-dive-pill-project"
            />
          ) : null}
          {selectedWorkflow ? (
            <FilterPill
              name="Workflow"
              value={formatWorkflowLabel(selectedWorkflow)}
              onRemove={() => setSelectedWorkflow(null)}
              testId="deep-dive-pill-workflow"
            />
          ) : null}
          <button
            type="button"
            onClick={() => {
              setSelectedRepo(null);
              setSelectedProject(null);
              setSelectedWorkflow(null);
            }}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            Clear all
          </button>
        </div>
      ) : null}

      <Grid>
        {/* Section 1: Sessions & Conversations Explorer */}
        <DeepDiveSessionsSection
          topSessions={topSessions}
          topError={topError}
          onRetryTop={() => setTopAttempt((n) => n + 1)}
          lengths={lengths}
          tableData={tableData}
          tableLoading={tableLoading}
          tableError={tableError}
          onRetryTable={() => setTableAttempt((n) => n + 1)}
          search={sessionSearchInput}
          onSearch={setSessionSearchInput}
          sortBy={sessionSortBy}
          onSortBy={(next) => {
            setSessionSortBy(next);
            setSessionPage(1);
          }}
          page={sessionPage}
          pageSize={sessionPageSize}
          onPageChange={setSessionPage}
          onPageSizeChange={(next) => {
            setSessionPageSize(next);
            setSessionPage(1);
          }}
          modelNames={modelNames}
          longContextRequestsCount={govData?.summary.longContextRequests}
          onOpenTrace={openTrace}
          onFilterRepo={toggleRepo}
        />

        {/* Section 2: Repo, Project & Workflow Attribution */}
        <DeepDiveAttributionSection
          data={attrData}
          loading={attrLoading}
          error={attrError}
          onRetry={() => setAttrAttempt((n) => n + 1)}
          period={period}
          dimension={attrDimension}
          onDimensionChange={(next) => {
            setAttrDimension(next);
            setAttrPage(1);
          }}
          search={attrSearchInput}
          onSearch={setAttrSearchInput}
          sortBy={attrSortBy}
          onSortBy={(next) => {
            setAttrSortBy(next);
            setAttrPage(1);
          }}
          page={attrPage}
          pageSize={attrPageSize}
          onPageChange={setAttrPage}
          onPageSizeChange={(next) => {
            setAttrPageSize(next);
            setAttrPage(1);
          }}
          modelNames={modelNames}
          sessionsForSparklines={topSessions?.items ?? []}
          selectedRepo={selectedRepo}
          selectedProject={selectedProject}
          selectedWorkflow={selectedWorkflow}
          onSelectRepo={toggleRepo}
          onSelectProject={toggleProject}
          onSelectWorkflow={toggleWorkflow}
        />

        {/* Sections 3 & 4: Long-Context Cliff + Model Downgrade & Error Root-Cause */}
        <DeepDiveGovernanceSection
          governance={govData}
          governanceLoading={govLoading}
          governanceError={govError}
          onRetryGovernance={() => setGovAttempt((n) => n + 1)}
          promptSeries={promptSeries}
          sessions={topSessions?.items ?? []}
          modelNames={modelNames}
          onOpenTrace={openTrace}
          onFilterRepo={toggleRepo}
        />
      </Grid>

      {/* Section 5: Anomalies & spend bursts (moved off Savings -> Opportunities) */}
      <section aria-labelledby="deep-dive-anomalies-heading" className="space-y-3 pt-1" data-testid="costs-deep-dive-anomalies-section">
        <h2 id="deep-dive-anomalies-heading" className="text-lead font-semibold text-secondary-ink">
          Anomalies and spend bursts
        </h2>
        {efficiencyHealth.unavailable ? (
          <UsageUnavailableBanner
            title={efficiencyHealth.title}
            detail={efficiencyHealth.detail}
            onRetry={efficiency.reload}
            testId="costs-deep-dive-unavailable"
          />
        ) : (
        <>
        {efficiencyHealth.partial ? (
          <UsageUnavailableBanner
            title={efficiencyHealth.title}
            detail={efficiencyHealth.detail}
            onRetry={efficiency.reload}
            testId="costs-deep-dive-degraded"
          />
        ) : null}
        <Grid>
          {efficiency.data ? (
            <>
              <AnomalySpendTimelineCard
                efficiency={efficiency.data}
                anomalies={anomalies.data?.anomalies ?? []}
                onSelectAnomaly={(anomaly) =>
                  setHighlightedAnomaly((prev) => ({ anomaly, signal: (prev?.signal ?? 0) + 1 }))
                }
                onSelectBurst={(burst: RunawayBurstEvent) =>
                  setHighlightedBurst((prev) => ({
                    key: `${burst.userId}-${burst.hourIso}`,
                    signal: (prev?.signal ?? 0) + 1,
                  }))
                }
              />
              <BurstsCard
                efficiency={efficiency.data}
                highlightedBurstKey={highlightedBurst?.key ?? null}
                highlightSignal={highlightedBurst?.signal ?? 0}
              />
              <UnusualSpendCard
                efficiency={efficiency.data}
                span={efficiency.data.runawayBursts.length === 0 ? 6 : 12}
                highlightedAnomalyId={highlightedAnomaly?.anomaly.anomalyId ?? null}
                highlightedAnomalyStatus={highlightedAnomaly?.anomaly.status ?? null}
                highlightSignal={highlightedAnomaly?.signal ?? 0}
                onAnomaliesChanged={anomalies.reload}
              />
            </>
          ) : efficiency.error ? (
            <Card span={12} title="Anomalies and spend bursts">
              <LoadError
                what="Anomalies and spend bursts"
                detail={efficiency.error}
                onRetry={efficiency.reload}
              />
            </Card>
          ) : (
            <Card span={12} label="Loading anomalies and spend bursts">
              <Skeleton className="h-[260px] w-full" />
            </Card>
          )}
        </Grid>
        </>
        )}
      </section>

      <TraceWaterfallDrawer traceId={selectedTraceId} onClose={closeTrace} />
    </div>
  );
}
