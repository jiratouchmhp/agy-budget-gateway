import { useMemo, useState } from 'react';
import type {
  AttributionDimension,
  DeepDiveAttributionResponse,
  DeepDiveSessionRow,
} from '@agy/shared';
import { FolderGit2, GitBranch, Layers } from 'lucide-react';
import { cn } from '../../utils/cn';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { PaginationBar } from '../PaginationBar';
import { BarList } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { NEUTRAL_COLOR, SERIES_COLORS } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod } from '../ui/ScopeBar';
import { Table, Th } from '../ui/Table';
import {
  Sparkline,
  StackedAreaChart,
  formatCount,
  formatMoney,
  type StackedAreaSeries,
} from '../viz';
import {
  formatShare,
  formatTokenCount,
  formatWorkflowLabel,
  resolveModelDisplayName,
} from './costsUtils';
import { FilterSelect, SearchBox, ShareBar } from './parts';
import { endsToday, groupDays } from './periods';

export type AttributionSortBy =
  | 'totalUsd'
  | 'totalTokens'
  | 'cacheHitRatePct'
  | 'activeUsersCount'
  | 'requestCount'
  | 'label';

const ATTRIBUTION_SORT_OPTIONS: ReadonlyArray<{ value: AttributionSortBy; label: string }> = [
  { value: 'totalUsd', label: 'Highest spend' },
  { value: 'totalTokens', label: 'Most tokens' },
  { value: 'cacheHitRatePct', label: 'Highest cache hit' },
  { value: 'activeUsersCount', label: 'Most active users' },
  { value: 'requestCount', label: 'Most requests' },
  { value: 'label', label: 'Name A–Z' },
];

const WORKFLOW_SERIES_META = [
  { id: 'interactive_ide', label: 'Interactive IDE', field: 'interactiveIdeUsd', color: SERIES_COLORS[0] },
  { id: 'ci_agent', label: 'CI agent', field: 'ciAgentUsd', color: SERIES_COLORS[1] },
  { id: 'background_subagent', label: 'Background agent', field: 'backgroundSubagentUsd', color: SERIES_COLORS[2] },
  { id: 'api', label: 'API', field: 'apiUsd', color: SERIES_COLORS[3] },
  { id: 'unattributed', label: 'Unattributed', field: 'unattributedUsd', color: NEUTRAL_COLOR },
] as const;

interface DeepDiveAttributionSectionProps {
  data: DeepDiveAttributionResponse | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  period: SelectedPeriod;
  dimension: Extract<AttributionDimension, 'repo' | 'project'>;
  onDimensionChange: (next: Extract<AttributionDimension, 'repo' | 'project'>) => void;
  search: string;
  onSearch: (next: string) => void;
  sortBy: AttributionSortBy;
  onSortBy: (next: AttributionSortBy) => void;
  page: number;
  pageSize: number;
  onPageChange: (next: number) => void;
  onPageSizeChange: (next: number) => void;
  modelNames: ReadonlyMap<string, string>;
  /** Real sessions payload used to derive daily spend sparklines per repo/project with zero extra API calls. */
  sessionsForSparklines: readonly DeepDiveSessionRow[];
  selectedRepo: string | null;
  selectedProject: string | null;
  selectedWorkflow: string | null;
  onSelectRepo: (repoSlug: string) => void;
  onSelectProject: (projectTag: string) => void;
  onSelectWorkflow: (workflowType: string) => void;
}

export function DeepDiveAttributionSection({
  data,
  loading,
  error,
  onRetry,
  period,
  dimension,
  onDimensionChange,
  search,
  onSearch,
  sortBy,
  onSortBy,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  modelNames,
  sessionsForSparklines,
  selectedRepo,
  selectedProject,
  selectedWorkflow,
  onSelectRepo,
  onSelectProject,
  onSelectWorkflow,
}: DeepDiveAttributionSectionProps) {
  const [workflowScale, setWorkflowScale] = useState<'usd' | 'pct'>('usd');

  const trend = data?.workflowTrend ?? [];
  const groups = useMemo(() => groupDays(trend.map((d) => d.date)), [trend]);

  const workflowSeries = useMemo<StackedAreaSeries[]>(() => {
    if (trend.length === 0) return [];
    return WORKFLOW_SERIES_META.map((wf) => ({
      id: wf.id,
      label: wf.label,
      color: wf.color,
      values: groups.add(trend.map((pt) => pt[wf.field] ?? 0)),
    })).filter((s) => s.values.some((v) => v > 0));
  }, [trend, groups]);

  // Build real daily spend sparklines for repos/projects from loaded session records aligned with workflowTrend dates.
  const sparklineByKey = useMemo(() => {
    const map = new Map<string, number[]>();
    const dates = trend.map((t) => t.date);
    if (dates.length < 2 || sessionsForSparklines.length === 0) return map;
    const dayIndex = new Map(dates.map((d, i) => [d, i]));
    for (const s of sessionsForSparklines) {
      const key = dimension === 'repo' ? s.repoSlug : s.projectTag;
      if (!key) continue;
      const dayKey = (s.lastEventAt || s.startedAt || '').slice(0, 10);
      const idx = dayIndex.get(dayKey);
      if (idx === undefined) continue;
      let arr = map.get(key);
      if (!arr) {
        arr = new Array<number>(dates.length).fill(0);
        map.set(key, arr);
      }
      arr[idx] += s.totalUsd;
    }
    return map;
  }, [trend, sessionsForSparklines, dimension]);

  const coverage = data?.coverage;
  const rows = data?.items ?? [];
  const totalRows = data?.total ?? 0;
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const workflows = (data?.byWorkflow ?? []).filter((w) => w.totalUsd > 0 || w.requestCount > 0);

  return (
    <>
      <Card
        span={8}
        wide
        icon={Layers}
        title="Spend by workflow over time"
        finding={
          coverage && coverage.totalSpendUsd > 0
            ? `**${formatShare(coverage.workflowCoveragePct)}** of requests carry a workflow tag across **${formatMoney(coverage.totalSpendUsd)}** total spend.`
            : null
        }
        info="Daily spend split across interactive IDE coding, CI agents, background subagents, and direct API workloads. Click any legend pill to solo a workflow."
        action={
          workflowSeries.length > 0 ? (
            <Segmented
              label="Workflow chart scale"
              testId="costs-deep-dive-workflow-scale"
              value={workflowScale}
              onChange={setWorkflowScale}
              options={[
                { id: 'usd', label: 'Spend' },
                { id: 'pct', label: 'Share (%)' },
              ]}
            />
          ) : undefined
        }
        testId="costs-deep-dive-workflow-chart-card"
      >
        {error ? (
          <LoadError what="Workflow spend trend" detail={error} onRetry={onRetry} />
        ) : loading && !data ? (
          <Skeleton className="h-[260px] w-full" />
        ) : workflowSeries.length === 0 ? (
          <EmptyArt
            size="sm"
            title="No workflow spend in this period"
            detail="Workflow attribution appears once IDE extensions, CI runners, or background agents send requests."
          />
        ) : (
          <StackedAreaChart
            label="Daily spend by workflow type"
            testId="costs-deep-dive-workflow-chart"
            height={256}
            x={groups.labels}
            titles={groups.titles}
            series={workflowSeries}
            normalized={workflowScale === 'pct'}
            formatValue={formatMoney}
            todayIsPartial={endsToday(period) && !groups.weekly}
          />
        )}
      </Card>

      <Card
        span={4}
        wide
        icon={GitBranch}
        title="Attribution coverage"
        info="Share of requests carrying git repository, project tag, and workflow metadata. Select a workflow below to filter the Diagnostics view."
        testId="costs-deep-dive-attribution-coverage"
      >
        {error ? (
          <LoadError what="Attribution coverage" detail={error} onRetry={onRetry} />
        ) : loading && !data ? (
          <Skeleton className="h-[260px] w-full" />
        ) : !coverage || coverage.totalRequests === 0 ? (
          <EmptyArt size="sm" title="No attributed requests yet" />
        ) : (
          <div className="flex flex-1 flex-col justify-between gap-4">
            <BarList
              label="Metadata tagging coverage"
              max={100}
              items={[
                {
                  id: 'repo-cov',
                  label: 'Repositories',
                  value: coverage.repoCoveragePct,
                  display: formatShare(coverage.repoCoveragePct),
                  right: formatMoney(coverage.repoTaggedSpendUsd),
                  color: SERIES_COLORS[0],
                },
                {
                  id: 'proj-cov',
                  label: 'Projects',
                  value: coverage.projectCoveragePct,
                  display: formatShare(coverage.projectCoveragePct),
                  right: formatMoney(coverage.projectTaggedSpendUsd),
                  color: SERIES_COLORS[1],
                },
                {
                  id: 'wf-cov',
                  label: 'Workflows',
                  value: coverage.workflowCoveragePct,
                  display: formatShare(coverage.workflowCoveragePct),
                  right: formatMoney(coverage.workflowTaggedSpendUsd),
                  color: SERIES_COLORS[2],
                },
              ]}
            />
            {workflows.length > 0 ? (
              <div className="border-t border-line pt-3">
                <p className="mb-2 text-caption font-medium text-muted">Filter by workflow</p>
                <div className="flex flex-wrap gap-1.5">
                  {workflows
                    .filter((w) => !w.isUnattributed)
                    .slice(0, 5)
                    .map((w) => {
                      const active = selectedWorkflow === w.key;
                      return (
                        <button
                          key={w.key}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onSelectWorkflow(w.key)}
                          className={cn(
                            'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 text-caption font-medium transition-colors',
                            active
                              ? 'border-plot bg-accent-subtle text-plot'
                              : 'border-line bg-card text-ink hover:border-line-strong hover:bg-well',
                          )}
                        >
                          <span>{formatWorkflowLabel(w.key)}</span>
                          <span className="font-mono-tabular text-muted">{formatMoney(w.totalUsd)}</span>
                        </button>
                      );
                    })}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </Card>

      <Card
        span={12}
        flush
        icon={FolderGit2}
        title="Repository and project attribution"
        info="Select any repository or project row to cross-filter every chart and table on the Diagnostics tab."
        testId="costs-deep-dive-attribution-table-card"
        className={cn('transition-opacity duration-200', loading && rows.length > 0 && 'opacity-70')}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] pb-3.5">
          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
            <Segmented
              label="Attribution dimension"
              testId="costs-deep-dive-attribution-dimension"
              value={dimension}
              onChange={onDimensionChange}
              options={[
                { id: 'repo', label: 'Repositories', count: data?.byRepo.length },
                { id: 'project', label: 'Projects', count: data?.byProject.length },
              ]}
            />
            <SearchBox
              testId="costs-deep-dive-attribution-search"
              label={`Search ${dimension === 'repo' ? 'repositories' : 'projects'}`}
              placeholder={dimension === 'repo' ? 'Search repositories…' : 'Search projects…'}
              value={search}
              onChange={onSearch}
            />
            <FilterSelect
              testId="costs-deep-dive-attribution-sort"
              label="Sort attribution table"
              value={sortBy}
              options={ATTRIBUTION_SORT_OPTIONS}
              onChange={(v) => onSortBy(v as AttributionSortBy)}
            />
          </div>
          <p className="font-mono-tabular text-small text-mid">
            <b className="font-semibold text-ink">{formatCount(totalRows)}</b>{' '}
            {dimension === 'repo'
              ? totalRows === 1
                ? 'repository'
                : 'repositories'
              : totalRows === 1
                ? 'project'
                : 'projects'}
          </p>
        </div>

        {error ? (
          <div className="px-[18px] pb-4">
            <LoadError what="Repository and project attribution" detail={error} onRetry={onRetry} />
          </div>
        ) : loading && rows.length === 0 ? (
          <div className="px-[18px] pb-[18px]" aria-busy="true">
            <Skeleton className="h-64 w-full" />
          </div>
        ) : rows.length === 0 ? (
          <EmptyArt
            size="sm"
            scene={search ? 'search' : 'list'}
            title={
              search
                ? `No ${dimension === 'repo' ? 'repositories' : 'projects'} match your search`
                : dimension === 'repo'
                  ? 'No repository tags recorded yet'
                  : 'No project tags recorded yet'
            }
            action={
              search ? (
                <button type="button" onClick={() => onSearch('')} className="ledger-btn-secondary">
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <Table
            bare
            label={dimension === 'repo' ? 'Spend by repository' : 'Spend by project'}
            minWidth={840}
            className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
            footer={
              totalRows > pageSize || page > 1 ? (
                <PaginationBar
                  page={page}
                  pageSize={pageSize}
                  total={totalRows}
                  totalPages={totalPages}
                  itemLabel={dimension === 'repo' ? 'repositories' : 'projects'}
                  onPageChange={onPageChange}
                  onPageSizeChange={onPageSizeChange}
                />
              ) : undefined
            }
          >
            <thead>
              <tr>
                <Th sorted={sortBy === 'label' ? 'asc' : null} onSort={() => onSortBy('label')}>
                  {dimension === 'repo' ? 'Repository' : 'Project'}
                </Th>
                <Th className="max-[1379px]:hidden">Trend</Th>
                <Th className="w-[14%] min-w-[110px]">Share</Th>
                <Th align="right" sorted={sortBy === 'totalUsd' ? 'desc' : null} onSort={() => onSortBy('totalUsd')}>
                  Spend
                </Th>
                <Th align="right" sorted={sortBy === 'totalTokens' ? 'desc' : null} onSort={() => onSortBy('totalTokens')}>
                  Tokens
                </Th>
                <Th align="right" title="Cache hit rate" sorted={sortBy === 'cacheHitRatePct' ? 'desc' : null} onSort={() => onSortBy('cacheHitRatePct')}>
                  Cache hit
                </Th>
                <Th align="right" title="Blocked or error percentage">
                  Blocked %
                </Th>
                <Th align="right" title="Active users" sorted={sortBy === 'activeUsersCount' ? 'desc' : null} onSort={() => onSortBy('activeUsersCount')}>
                  Users
                </Th>
                <Th>Top model</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const blockedRatePct =
                  row.requestCount > 0 ? (100 * row.blockedCount) / row.requestCount : 0;
                const isSelected =
                  dimension === 'repo'
                    ? selectedRepo === row.key
                    : selectedProject === row.key;
                const selectable = !row.isUnattributed;
                const spark = sparklineByKey.get(row.key);
                const topModelLabel = row.topModel
                  ? resolveModelDisplayName(row.topModel, modelNames)
                  : null;
                return (
                  <tr
                    key={`${row.dimension}-${row.key}`}
                    data-testid={`deep-dive-attr-row-${row.key}`}
                    data-selected={isSelected || undefined}
                    onClick={
                      selectable
                        ? () =>
                            dimension === 'repo'
                              ? onSelectRepo(row.key)
                              : onSelectProject(row.key)
                        : undefined
                    }
                    className={cn(
                      selectable && 'cursor-pointer',
                      isSelected && 'bg-accent-subtle/70',
                    )}
                  >
                    <td>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={cn(
                              'max-w-[165px] truncate font-code font-medium min-[1400px]:max-w-[210px]',
                              selectable ? 'text-plot' : 'text-mid',
                            )}
                            title={row.label}
                          >
                            {row.label}
                          </span>
                          {isSelected ? <Chip tone="blue">Filtered</Chip> : null}
                        </div>
                        {row.topTeamName ? (
                          <p title={row.topTeamName} className="max-w-[165px] truncate text-caption text-muted min-[1400px]:max-w-[210px]">
                            {row.topTeamName}
                          </p>
                        ) : null}
                      </div>
                    </td>
                    <td className="max-[1379px]:hidden">
                      {spark && spark.some((v) => v > 0) ? (
                        <div className="w-[76px]">
                          <Sparkline
                            values={spark}
                            label={`Daily spend trend for ${row.label}`}
                            color={isSelected ? 'var(--plot)' : 'var(--viz-1)'}
                          />
                        </div>
                      ) : (
                        <span className="text-caption text-muted">—</span>
                      )}
                    </td>
                    <td>
                      <ShareBar pct={row.sharePct} />
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className="font-semibold text-secondary-ink">{formatMoney(row.totalUsd)}</span>
                      <span className="block text-caption text-muted">
                        {formatCount(row.requestCount)} {row.requestCount === 1 ? 'request' : 'requests'}
                      </span>
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                      {formatTokenCount(row.totalTokens)}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                      {row.inputTokens > 0 ? formatShare(row.cacheHitRatePct) : '—'}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className={blockedRatePct >= 5 ? 'font-semibold text-bad' : 'text-mid'}>
                        {formatShare(blockedRatePct)}
                      </span>
                      {row.downgradedCount > 0 ? (
                        <span className="block text-caption text-warn">
                          {formatCount(row.downgradedCount)} downgraded
                        </span>
                      ) : null}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap text-ink">
                      {formatCount(row.activeUsersCount)}
                    </td>
                    <td>
                      {row.topModel && topModelLabel ? (
                        <div className="flex items-center gap-2">
                          <VendorMark provider={inferVendorFromModel(row.topModel)} size={20} />
                          <span className="max-w-[132px] truncate text-ink min-[1400px]:max-w-[155px]" title={topModelLabel}>
                            {topModelLabel}
                          </span>
                        </div>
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
    </>
  );
}
