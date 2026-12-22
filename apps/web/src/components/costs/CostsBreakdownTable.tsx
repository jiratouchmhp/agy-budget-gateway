import { useEffect, useMemo, useState } from 'react';
import type {
  ModelUsageRow,
  ScopeType,
  ScopeUsageRow,
  SurfaceUsageRow,
} from '@agy/shared';
import { ChevronRight, Search, X } from 'lucide-react';
import type { AttributionDimensionRow, UsageAttributionSummary } from '../../api/client';
import { Link, useRoute } from '../../router';
import { cn } from '../../utils/cn';
import { formatPercent, formatProviderLabel, formatTokens } from '../../utils/format';
import { BudgetBar } from '../BudgetBar';
import { PaginationBar } from '../PaginationBar';
import { EmptyNote, linkClass } from '../ui/Page';
import {
  formatClientSurfaceLabel,
  formatMoneySummary,
  formatMoneyTable,
  formatWorkflowLabel,
} from './costsUtils';

export type BreakdownTabId = 'children' | 'model' | 'surface' | 'repo';
export type ChildSortOption = 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';

interface CostsBreakdownTableProps {
  activeTab: BreakdownTabId;
  onSelectTab: (tab: BreakdownTabId) => void;
  childScopeType: ScopeType | 'surface';
  byChildScope: ScopeUsageRow[];
  childPagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  childSearchInput: string;
  onChildSearchChange: (value: string) => void;
  childSort: ChildSortOption;
  onChildSortChange: (sort: ChildSortOption) => void;
  onChildPageChange: (page: number) => void;
  byModel: ModelUsageRow[];
  bySurface: SurfaceUsageRow[];
  attribution?: UsageAttributionSummary;
  canViewRequests: boolean;
  onDrillScope: (scopeType: ScopeType, scopeId: string) => void;
}

function isAttributedRow(row: AttributionDimensionRow): boolean {
  const k = row.key.trim().toLowerCase();
  const l = row.label.trim().toLowerCase();
  if (!k || !l) return false;
  if (
    k === 'unattributed' ||
    k === 'unknown' ||
    k === 'none' ||
    k === '(none)' ||
    l.startsWith('unattributed')
  ) {
    return false;
  }
  return true;
}

const CLIENT_PAGE_SIZE = 12;

export function CostsBreakdownTable({
  activeTab,
  onSelectTab,
  childScopeType,
  byChildScope,
  childPagination,
  childSearchInput,
  onChildSearchChange,
  childSort,
  onChildSortChange,
  onChildPageChange,
  byModel,
  bySurface,
  attribution,
  canViewRequests,
  onDrillScope,
}: CostsBreakdownTableProps) {
  const { route } = useRoute();
  const [attributionMode, setAttributionMode] = useState<'repo' | 'project'>('repo');
  const [modelPage, setModelPage] = useState(1);

  useEffect(() => {
    setModelPage(1);
  }, [byModel.length]);

  const hasChildLevel = childScopeType !== 'surface';
  const childLabel =
    childScopeType === 'bu'
      ? 'Units'
      : childScopeType === 'team'
        ? 'Teams'
        : childScopeType === 'user'
          ? 'People'
          : 'Client apps';

  const childTotal = childPagination?.total ?? byChildScope.length;
  const effectiveTab: BreakdownTabId =
    !hasChildLevel && activeTab === 'children' ? 'model' : activeTab;

  const tabs: Array<{ id: BreakdownTabId; label: string; count?: number }> = [
    ...(hasChildLevel ? [{ id: 'children' as const, label: childLabel, count: childTotal }] : []),
    { id: 'model', label: 'Models', count: byModel.length },
    { id: 'surface', label: 'Client apps', count: bySurface.length },
    { id: 'repo', label: 'Repositories and projects' },
  ];

  const drillLinkParams = (scopeType: ScopeType, scopeId: string) => ({
    scopeType,
    scopeId,
    month: route.params.month,
    range: route.params.range,
    source: route.params.source,
    kind: route.params.kind,
  });

  const sortedModels = useMemo(
    () => [...byModel].sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount),
    [byModel],
  );
  const modelTotalPages = Math.max(1, Math.ceil(sortedModels.length / CLIENT_PAGE_SIZE));
  const pagedModels = sortedModels.slice(
    (modelPage - 1) * CLIENT_PAGE_SIZE,
    modelPage * CLIENT_PAGE_SIZE,
  );

  const sortedSurfaces = useMemo(
    () => [...bySurface].sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount),
    [bySurface],
  );

  const rawAttributionRows =
    attributionMode === 'repo'
      ? (attribution?.byRepo ?? [])
      : (attribution?.byProject ?? []);
  const attributedRows = useMemo(
    () => rawAttributionRows.filter(isAttributedRow),
    [rawAttributionRows],
  );

  const attributedWorkflows = useMemo(
    () => (attribution?.byWorkflow ?? []).filter(isAttributedRow),
    [attribution?.byWorkflow],
  );

  return (
    <div className="space-y-3" data-testid="costs-breakdown-section">
      {/* Tab header + view-relevant controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line">
        <div
          role="tablist"
          aria-label="Cost breakdown"
          className="no-scrollbar -mb-px flex gap-5 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const selected = effectiveTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelectTab(tab.id)}
                className={cn(
                  'shrink-0 border-b-2 pt-2 pb-2.5 sm:pt-1 text-body font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  selected
                    ? 'border-plot text-ink'
                    : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                {tab.label}
                {tab.count !== undefined ? (
                  <span className="ml-1.5 font-mono-tabular text-muted">
                    {tab.count.toLocaleString('en-US')}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {effectiveTab === 'children' && hasChildLevel ? (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <input
                type="text"
                aria-label={`Search ${childLabel.toLowerCase()}`}
                value={childSearchInput}
                onChange={(e) => onChildSearchChange(e.target.value)}
                placeholder={`Search ${childLabel.toLowerCase()}…`}
                className="preline-search-soft h-10 sm:h-9 w-48 sm:w-52 py-1 pr-7 pl-8 text-small"
              />
              {childSearchInput ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => onChildSearchChange('')}
                  className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <select
              aria-label={`Sort ${childLabel.toLowerCase()}`}
              value={childSort}
              onChange={(e) => onChildSortChange(e.target.value as ChildSortOption)}
              className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              <option value="spend_desc">Highest spend</option>
              <option value="tokens_desc">Most tokens</option>
              <option value="requests_desc">Most requests</option>
              <option value="name_asc">Name A–Z</option>
            </select>
          </div>
        ) : effectiveTab === 'repo' ? (
          <div className="mb-2 inline-flex rounded-lg bg-well p-0.5 text-small">
            <button
              type="button"
              onClick={() => setAttributionMode('repo')}
              className={cn(
                'min-h-8 rounded-md px-2.5 py-0.5 font-medium transition-colors',
                attributionMode === 'repo'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Repositories
            </button>
            <button
              type="button"
              onClick={() => setAttributionMode('project')}
              className={cn(
                'min-h-8 rounded-md px-2.5 py-0.5 font-medium transition-colors',
                attributionMode === 'project'
                  ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Projects
            </button>
          </div>
        ) : null}
      </div>

      {/* Tab 1: Next level down (Units / Teams / People) */}
      {effectiveTab === 'children' && hasChildLevel ? (
        byChildScope.length === 0 ? (
          <EmptyNote
            title={`No ${childLabel.toLowerCase()} match`}
            body={
              childSearchInput
                ? 'Try clearing the search box to see all items in this scope.'
                : 'Spend by unit, team, or person appears here once usage is recorded.'
            }
            action={
              childSearchInput ? (
                <button
                  type="button"
                  onClick={() => onChildSearchChange('')}
                  className="ledger-btn-secondary"
                >
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">{childLabel}</th>
                    <th scope="col" className="ledger-th text-right">Spend</th>
                    <th scope="col" className="ledger-th w-48">Cap and usage</th>
                    <th scope="col" className="ledger-th text-right">Requests</th>
                    <th scope="col" className="ledger-th text-right">Tokens</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {byChildScope.map((row) => {
                    const drillable = row.scopeType !== 'surface';
                    const utilPct = row.utilizationPct ?? 0;
                    const uncapped = Boolean(row.monthlyUncapped) || row.effectiveLimitUsd === null;
                    return (
                      <tr
                        key={row.scopeId}
                        data-testid={`costs-child-row-${row.scopeId}`}
                        onClick={() => {
                          if (drillable) onDrillScope(row.scopeType as ScopeType, row.scopeId);
                        }}
                        className={cn(
                          'transition-colors hover:bg-surface-hover',
                          drillable && 'cursor-pointer',
                        )}
                      >
                        <td className="px-3.5 py-3">
                          <div className="min-w-0">
                            {drillable ? (
                              <Link
                                to={{
                                  page: 'costs',
                                  view: 'overview',
                                  params: drillLinkParams(row.scopeType as ScopeType, row.scopeId),
                                }}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 font-medium text-ink hover:text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded"
                              >
                                <span>{row.scopeName}</span>
                                <ChevronRight
                                  className="size-3.5 shrink-0 text-muted"
                                  strokeWidth={1.75}
                                  aria-hidden="true"
                                />
                              </Link>
                            ) : (
                              <span className="font-medium text-ink">{row.scopeName}</span>
                            )}
                            {row.subtitle || row.costCenter ? (
                              <p
                                title={[
                                  row.subtitle?.replace(/\bprovisioned\b/gi, 'people'),
                                  row.costCenter,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                                className="mt-0.5 max-w-[280px] truncate text-caption text-muted"
                              >
                                {[
                                  row.subtitle?.replace(/\bprovisioned\b/gi, 'people'),
                                  row.costCenter,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </p>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                          <span className="font-semibold text-ink">
                            {formatMoneyTable(row.totalUsd)}
                          </span>
                          {row.cacheSavingsUsd > 0 ? (
                            <span className="mt-0.5 block text-caption text-positive">
                              Saved {formatMoneyTable(row.cacheSavingsUsd)}
                            </span>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-3">
                          {uncapped ? (
                            <span className="text-small text-muted">No cap</span>
                          ) : (
                            <div className="space-y-1">
                              <div className="flex items-baseline justify-between gap-2 font-mono-tabular text-caption">
                                <span className="font-medium text-ink">
                                  {formatPercent(utilPct, 0)}
                                </span>
                                <span className="text-muted">
                                  of {formatMoneySummary(row.effectiveLimitUsd)}
                                </span>
                              </div>
                              <BudgetBar utilizationPct={utilPct} compact showTicks={false} />
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-ink whitespace-nowrap">
                          <span>{row.requestCount.toLocaleString('en-US')}</span>
                          {row.blockedCount > 0 ? (
                            <span className="mt-0.5 block text-caption text-status-blocked">
                              {row.blockedCount} stopped
                            </span>
                          ) : null}
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                          <span>{formatTokens(row.totalTokens)}</span>
                          {row.cacheHitRatePct > 0 ? (
                            <span className="mt-0.5 block text-caption text-muted">
                              {row.cacheHitRatePct.toFixed(0)}% cached
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {childPagination && childPagination.totalPages > 1 ? (
              <PaginationBar
                page={childPagination.page}
                pageSize={childPagination.pageSize}
                total={childPagination.total}
                totalPages={childPagination.totalPages}
                itemLabel={childLabel.toLowerCase()}
                onPageChange={onChildPageChange}
              />
            ) : null}
          </div>
        )
      ) : null}

      {/* Tab 2: Models */}
      {effectiveTab === 'model' ? (
        sortedModels.length === 0 ? (
          <EmptyNote
            title="No model spend in this period"
            body="Models appear here once requests are completed in the selected scope and period."
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[660px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">Model</th>
                    <th scope="col" className="ledger-th w-40">Share</th>
                    <th scope="col" className="ledger-th text-right">Spend</th>
                    <th scope="col" className="ledger-th text-right">Requests</th>
                    <th scope="col" className="ledger-th text-right">Tokens</th>
                    <th scope="col" className="ledger-th text-right">Cache hit</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pagedModels.map((m) => (
                    <tr key={m.modelId} className="transition-colors hover:bg-surface-hover">
                      <td className="px-3.5 py-3">
                        {canViewRequests ? (
                          <Link
                            to={{
                              page: 'costs',
                              view: 'requests',
                              params: {
                                scopeType: route.params.scopeType,
                                scopeId: route.params.scopeId,
                                month: route.params.month,
                                range: route.params.range,
                                kind: m.modelId,
                              },
                            }}
                            className={linkClass}
                          >
                            {m.displayName}
                          </Link>
                        ) : (
                          <span className="font-medium text-ink">{m.displayName}</span>
                        )}
                        <p className="mt-0.5 text-caption text-muted">
                          {formatProviderLabel(m.provider)}
                        </p>
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="flex items-center gap-2.5">
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                            <div
                              className="h-full rounded-full bg-blue-4"
                              style={{ width: `${Math.max(m.sharePct > 0 ? 3 : 0, Math.min(100, m.sharePct))}%` }}
                            />
                          </div>
                          <span className="w-10 shrink-0 text-right font-mono-tabular text-caption text-mid">
                            {m.sharePct.toFixed(0)}%
                          </span>
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                        {formatMoneyTable(m.totalUsd)}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-ink whitespace-nowrap">
                        {m.requestCount.toLocaleString('en-US')}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {formatTokens(m.totalTokens)}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {m.totalInputTokens > 0 ? `${m.cacheHitRatePct.toFixed(0)}%` : 'Not used'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {modelTotalPages > 1 ? (
              <PaginationBar
                page={modelPage}
                pageSize={CLIENT_PAGE_SIZE}
                total={sortedModels.length}
                totalPages={modelTotalPages}
                itemLabel="models"
                onPageChange={setModelPage}
              />
            ) : null}
          </div>
        )
      ) : null}

      {/* Tab 3: Client apps */}
      {effectiveTab === 'surface' ? (
        sortedSurfaces.length === 0 ? (
          <EmptyNote
            title="No client app usage in this period"
            body="Editors and command-line tools appear here once requests arrive from connected workstations."
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">Client app</th>
                    <th scope="col" className="ledger-th w-44">Share</th>
                    <th scope="col" className="ledger-th text-right">Spend</th>
                    <th scope="col" className="ledger-th text-right">Requests</th>
                    <th scope="col" className="ledger-th text-right">Tokens</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {sortedSurfaces.map((s) => (
                    <tr key={s.clientSurface} className="transition-colors hover:bg-surface-hover">
                      <td className="px-3.5 py-3 font-medium text-ink">
                        {formatClientSurfaceLabel(s.clientSurface)}
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="flex items-center gap-2.5">
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                            <div
                              className="h-full rounded-full bg-blue-4"
                              style={{ width: `${Math.max(s.sharePct > 0 ? 3 : 0, Math.min(100, s.sharePct))}%` }}
                            />
                          </div>
                          <span className="w-10 shrink-0 text-right font-mono-tabular text-caption text-mid">
                            {s.sharePct.toFixed(0)}%
                          </span>
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                        {formatMoneyTable(s.totalUsd)}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-ink whitespace-nowrap">
                        {s.requestCount.toLocaleString('en-US')}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                        {formatTokens(s.totalTokens)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : null}

      {/* Tab 4: Repositories and projects */}
      {effectiveTab === 'repo' ? (
        attributedRows.length === 0 ? (
          <EmptyNote
            title={
              attributionMode === 'repo'
                ? 'Repository names are not being sent yet'
                : 'Project tags are not being sent yet'
            }
            body={
              attributionMode === 'repo'
                ? 'Repository names are not being sent yet — they appear once engineers connect with a version that sends git repo metadata.'
                : 'Project tags are not being sent yet — they appear once engineers or automation pipelines send project metadata with requests.'
            }
          />
        ) : (
          <div className="space-y-3">
            <div className="overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[580px] border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">
                        {attributionMode === 'repo' ? 'Repository' : 'Project'}
                      </th>
                      <th scope="col" className="ledger-th w-44">Share</th>
                      <th scope="col" className="ledger-th text-right">Spend</th>
                      <th scope="col" className="ledger-th text-right">Requests</th>
                      <th scope="col" className="ledger-th text-right">Active people</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {attributedRows.slice(0, 20).map((row) => (
                      <tr key={row.key} className="transition-colors hover:bg-surface-hover">
                        <td className="px-3.5 py-3 font-medium text-ink">
                          <span className="font-code text-small">{row.label}</span>
                        </td>
                        <td className="px-3.5 py-3">
                          <div className="flex items-center gap-2.5">
                            <div className="h-2 flex-1 overflow-hidden rounded-full bg-well">
                              <div
                                className="h-full rounded-full bg-blue-4"
                                style={{ width: `${Math.max(row.sharePct > 0 ? 3 : 0, Math.min(100, row.sharePct))}%` }}
                              />
                            </div>
                            <span className="w-10 shrink-0 text-right font-mono-tabular text-caption text-mid">
                              {row.sharePct.toFixed(0)}%
                            </span>
                          </div>
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink whitespace-nowrap">
                          {formatMoneyTable(row.totalUsd)}
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-ink whitespace-nowrap">
                          {row.requestCount.toLocaleString('en-US')}
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-mid whitespace-nowrap">
                          {row.activeUsersCount.toLocaleString('en-US')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {attributedWorkflows.length > 0 ? (
              <p className="text-small text-muted">
                Workflows:{' '}
                {attributedWorkflows
                  .slice(0, 4)
                  .map((wf) => `${formatWorkflowLabel(wf.key)} (${wf.sharePct.toFixed(0)}%)`)
                  .join(' · ')}
              </p>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}
