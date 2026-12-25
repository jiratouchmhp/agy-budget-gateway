import { useEffect, useMemo, useState } from 'react';
import type { ChildSpendRow, ScopeType } from '@agy/shared';
import type { AttributionDimensionRow, ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { formatWorkflowLabel } from './costsUtils';
import { AppsTable, AttributionTable, ChildrenTable, ModelsTable, trendsById, type ChildSort, type Trends } from './BreakdownTables';
import { useSeries, type SeriesFilterOptions, type SeriesState } from './hooks';
import { FilterSelect, SearchBox } from './parts';
import { isThisMonth } from './periods';

export type BreakdownTab = 'children' | 'model' | 'surface' | 'repo';

const PAGE_SIZE = 12;
const SORTS: ReadonlyArray<{ value: ChildSort; label: string }> = [
  { value: 'spend_desc', label: 'Highest spend' },
  { value: 'tokens_desc', label: 'Most tokens' },
  { value: 'requests_desc', label: 'Most requests' },
  { value: 'name_asc', label: 'Name A–Z' },
];
const LEVELS: Record<string, { one: string; many: string }> = {
  bu: { one: 'Unit', many: 'Units' },
  team: { one: 'Team', many: 'Teams' },
  user: { one: 'Person', many: 'People' },
};

/** Usage without a repository or project name is not a row of its own. */
function hasName(row: AttributionDimensionRow): boolean {
  const key = row.key.trim().toLowerCase();
  return key !== '' && row.label.trim() !== '' && !['unattributed', 'unknown', 'none', '(none)'].includes(key) && !/^unattributed/i.test(row.label.trim());
}

interface CostsBreakdownTableProps {
  data: ExtendedTokenUsageAnalyticsResponse;
  scope: SelectedScope;
  period: SelectedPeriod;
  /** Trends and outlooks cover all usage when caps are shown; filters pass through to series. */
  filtered: boolean;
  filters?: SeriesFilterOptions;
  /** Spend per day of units and teams. */
  outlook: SeriesState;
  tab: BreakdownTab;
  onTab: (tab: BreakdownTab) => void;
  search: string;
  onSearch: (value: string) => void;
  sort: ChildSort;
  onSort: (sort: ChildSort) => void;
  onPage: (page: number) => void;
  canViewRequests: boolean;
  onOpen: (scopeType: ScopeType, scopeId: string) => void;
  app: string | null;
  onApp: (app: string) => void;
}

/** The same spend by unit, model, app and repository. */
export function CostsBreakdownTable({
  data,
  scope,
  period,
  filtered,
  filters,
  outlook,
  tab: wanted,
  onTab,
  search,
  onSearch,
  sort,
  onSort,
  onPage,
  canViewRequests,
  onOpen,
  app,
  onApp,
}: CostsBreakdownTableProps) {
  const [mode, setMode] = useState<'repo' | 'project'>('repo');
  const [modelPage, setModelPage] = useState(1);
  const { byModel = [], bySurface = [], byChildScope = [], childPagination, attribution } = data;
  useEffect(() => setModelPage(1), [byModel.length]);

  const level = LEVELS[data.childScopeType];
  const tab: BreakdownTab = !level && wanted === 'children' ? 'model' : wanted;

  const models = useMemo(() => [...byModel].sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount), [byModel]);
  const apps = useMemo(() => [...bySurface].sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount), [bySurface]);
  const named = useMemo(() => ((mode === 'repo' ? attribution?.byRepo : attribution?.byProject) ?? []).filter(hasName), [mode, attribution]);
  const workflows = useMemo(() => (attribution?.byWorkflow ?? []).filter(hasName).slice(0, 4), [attribution]);
  const pages = Math.max(1, Math.ceil(models.length / PAGE_SIZE));

  const oneDay = (data.dailySeries ?? []).length < 2;
  // Trend lines are asked for when their tab opens, and for people only for those in view.
  const people = data.childScopeType === 'user' ? byChildScope.map((r) => r.scopeId) : [];
  const personTrends = useSeries(!oneDay && tab === 'children' && people.length > 0 ? ['spend_by_person'] : [], scope, period, people, filters);
  const kindTrends = useSeries(oneDay ? [] : tab === 'model' ? ['spend_by_model'] : tab === 'surface' ? ['spend_by_app'] : [], scope, period, undefined, filters);
  const childTrends = useMemo<Trends>(() => {
    if (oneDay) return null;
    if (data.childScopeType === 'user') {
      if (personTrends.error) return null;
      return personTrends.data ? new Map((personTrends.data.spendByPerson ?? []).map((p) => [p.userId, p.values])) : undefined;
    }
    if (outlook.error) return null;
    return outlook.data ? new Map((outlook.data.spendByChild ?? []).map((c) => [c.scopeId, c.values])) : undefined;
  }, [oneDay, data.childScopeType, personTrends.data, personTrends.error, outlook.data, outlook.error]);
  const outlooks = useMemo(() => new Map<string, ChildSpendRow>((outlook.data?.spendByChild ?? []).map((c) => [c.scopeId, c])), [outlook.data]);
  const trendOf = (rows: 'spendByModel' | 'spendByApp'): Trends =>
    oneDay || kindTrends.error ? null : kindTrends.data ? trendsById(kindTrends.data[rows]) : undefined;

  const tabs = [
    ...(level ? [{ id: 'children' as const, label: level.many, count: childPagination?.total ?? byChildScope.length }] : []),
    { id: 'model' as const, label: 'Models', count: models.length },
    { id: 'surface' as const, label: 'Apps', count: apps.length },
    { id: 'repo' as const, label: 'Repositories' },
  ];
  const many = level?.many.toLowerCase() ?? '';

  return (
    <Card span={12} flush label="Spend in detail" testId="costs-breakdown-section">
      <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
        <Segmented options={tabs} value={tab} onChange={onTab} label="Cost breakdown" />
        {tab === 'children' ? (
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <SearchBox label={`Search ${many}`} placeholder={`Search ${many}…`} value={search} onChange={onSearch} testId="costs-breakdown-search" />
            <FilterSelect label={`Sort ${many}`} value={sort} options={SORTS} onChange={(v) => onSort(v as ChildSort)} />
          </div>
        ) : tab === 'repo' ? (
          <Segmented
            options={[
              { id: 'repo', label: 'Repositories' },
              { id: 'project', label: 'Projects' },
            ]}
            value={mode}
            onChange={setMode}
            label="Group by"
          />
        ) : null}
      </div>

      {tab === 'children' ? (
        byChildScope.length === 0 ? (
          <EmptyArt
            size="sm"
            scene={search ? 'search' : 'list'}
            title={search ? `No ${many} match` : `No ${many} with spend yet`}
            action={
              search ? (
                <button type="button" onClick={() => onSearch('')} className="ledger-btn-secondary">
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <ChildrenTable
            label={level.one}
            rows={byChildScope}
            trends={childTrends}
            outlooks={outlooks}
            capPeriod={filtered ? 'filtered' : isThisMonth(period) ? 'now' : period.month ? 'month' : 'other'}
            sort={sort}
            onSort={onSort}
            onOpen={onOpen}
            footer={
              childPagination && childPagination.totalPages > 1 ? (
                <PaginationBar
                  page={childPagination.page}
                  pageSize={childPagination.pageSize}
                  total={childPagination.total}
                  totalPages={childPagination.totalPages}
                  itemLabel={many}
                  onPageChange={onPage}
                />
              ) : undefined
            }
          />
        )
      ) : tab === 'model' ? (
        models.length === 0 ? (
          <EmptyArt size="sm" scene="list" title="No model spend in this period" />
        ) : (
          <ModelsTable
            rows={models.slice((modelPage - 1) * PAGE_SIZE, modelPage * PAGE_SIZE)}
            trends={trendOf('spendByModel')}
            canViewRequests={canViewRequests}
            footer={
              pages > 1 ? (
                <PaginationBar page={modelPage} pageSize={PAGE_SIZE} total={models.length} totalPages={pages} itemLabel="models" onPageChange={setModelPage} />
              ) : undefined
            }
          />
        )
      ) : tab === 'surface' ? (
        apps.length === 0 ? (
          <EmptyArt size="sm" scene="list" title="No app has been used in this period" />
        ) : (
          <AppsTable rows={apps} trends={trendOf('spendByApp')} picked={app} onPick={onApp} />
        )
      ) : named.length === 0 ? (
        <EmptyArt
          size="sm"
          scene="list"
          title={mode === 'repo' ? 'Repository names are not being sent yet' : 'Project tags are not being sent yet'}
          detail={mode === 'repo' ? 'They appear once people use a version that sends the name of the git repository.' : 'They appear once people or automations send a project with their requests.'}
        />
      ) : (
        <>
          <AttributionTable label={mode === 'repo' ? 'Repository' : 'Project'} rows={named.slice(0, 20)} />
          {workflows.length > 0 ? (
            <p className="border-t border-line px-[18px] py-3 text-small text-muted">
              Workflows: {workflows.map((w) => `${formatWorkflowLabel(w.key)} (${w.sharePct.toFixed(0)}%)`).join(', ')}
            </p>
          ) : null}
        </>
      )}
    </Card>
  );
}
