import { useCallback, useEffect, useRef, useState } from 'react';
import type { TelemetrySourceId } from '@agy/shared';
import { ChevronRight, Search, X } from 'lucide-react';
import {
  getTopSpenders,
  type TopSpendersLeaderboardResponse,
  type TopSpendersParams,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { formatPercent, formatTokens } from '../../utils/format';
import { BudgetBar } from '../BudgetBar';
import { PaginationBar } from '../PaginationBar';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { formatMoneySummary, formatMoneyTable } from './costsUtils';

type PeopleSort = NonNullable<TopSpendersParams['sortBy']>;

const VALID_SORTS = new Set<PeopleSort>([
  'spend_desc',
  'utilization_desc',
  'tokens_desc',
  'requests_desc',
  'name_asc',
]);

function parsePeopleSort(raw?: string): PeopleSort {
  return raw && VALID_SORTS.has(raw as PeopleSort) ? (raw as PeopleSort) : 'spend_desc';
}

interface CostsPeopleViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  source: TelemetrySourceId;
  onResolvedScopeName: (name: string | null) => void;
}

export function CostsPeopleView({
  scope,
  period,
  source,
  onResolvedScopeName,
}: CostsPeopleViewProps) {
  const { route, navigate, setParams } = useRoute();
  const urlQ = route.params.q ?? '';
  const sortBy = parsePeopleSort(route.params.action);

  const [searchInput, setSearchInput] = useState(urlQ);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const debounceRef = useRef<number | null>(null);

  const [data, setData] = useState<TopSpendersLeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  const scopeType = scope.scopeType;
  const scopeId = scope.scopeId;
  const periodRange = period.range;
  const periodMonth = period.month;

  useEffect(() => {
    setPage(1);
  }, [scopeType, scopeId, periodRange, periodMonth, source, urlQ, sortBy]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    getTopSpenders(
      {
        scopeType,
        scopeId,
        range: periodMonth ? undefined : periodRange,
        month: periodMonth ?? undefined,
        source: source === 'all' ? undefined : source,
        search: urlQ || undefined,
        sortBy,
        page,
        pageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
        onResolvedScopeName(scopeType === 'user' ? res.scope.scopeName : null);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load people spend');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [
    scopeType,
    scopeId,
    periodRange,
    periodMonth,
    source,
    urlQ,
    sortBy,
    page,
    pageSize,
    reloadTick,
    onResolvedScopeName,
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

  const isRollingRange = !periodMonth && periodRange !== 'mtd';

  const personDrillRoute = (userId: string) => ({
    page: 'costs' as const,
    view: 'overview',
    params: {
      scopeType: 'user',
      scopeId: userId,
      month: route.params.month,
      range: route.params.range,
      source: route.params.source,
    },
  });

  if (loading && !data) {
    return (
      <div className="space-y-4" aria-busy="true">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <LoadError
        what="People spend"
        detail={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />
    );
  }

  return (
    <div className="space-y-4" data-testid="costs-people">
      {error ? (
        <LoadError
          what="Latest people spend"
          detail={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : null}

      {/* Search, sort, and summary count */}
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
              data-testid="costs-people-search"
              aria-label="Search people by name, email, team, or cost center"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search name, email, team…"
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
            aria-label="Sort people"
            data-testid="costs-people-sort"
            value={sortBy}
            onChange={(e) =>
              setParams(
                { action: e.target.value === 'spend_desc' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="spend_desc">Highest spend</option>
            <option value="utilization_desc">Highest cap usage</option>
            <option value="tokens_desc">Most tokens</option>
            <option value="requests_desc">Most requests</option>
            <option value="name_asc">Name A–Z</option>
          </select>
        </div>

        {data ? (
          <p className="font-mono-tabular text-small text-muted">
            {data.summary.activeUsersCount.toLocaleString('en-US')} active of{' '}
            {data.total.toLocaleString('en-US')}{' '}
            {data.total === 1 ? 'person' : 'people'}
          </p>
        ) : null}
      </div>

      {/* People table */}
      {!data || data.items.length === 0 ? (
        <EmptyNote
          title="No matching people"
          body={
            urlQ
              ? 'No one matched your search in this scope and period.'
              : 'People appear here once access is set up for this scope.'
          }
          action={
            urlQ ? (
              <button
                type="button"
                onClick={() => handleSearchChange('')}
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
            <table className="w-full min-w-[820px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th w-12 text-right">#</th>
                  <th scope="col" className="ledger-th">Person</th>
                  <th scope="col" className="ledger-th">Team and unit</th>
                  <th scope="col" className="ledger-th text-right">
                    {isRollingRange ? `Spend (${period.label.toLowerCase()})` : 'Monthly spend'}
                  </th>
                  <th scope="col" className="ledger-th w-48">Personal cap</th>
                  <th scope="col" className="ledger-th">Top model</th>
                  <th scope="col" className="ledger-th text-right">Requests</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.items.map((row) => {
                  const statusLabel =
                    row.status === 'blocked'
                      ? 'Stopped at cap'
                      : row.status === 'downgraded'
                        ? 'Cheaper model'
                        : row.status === 'alert'
                          ? 'Near cap'
                          : null;
                  const statusToneClass =
                    row.status === 'blocked'
                      ? 'text-status-blocked'
                      : row.status === 'downgraded'
                        ? 'text-status-downgraded'
                        : 'text-status-alert';

                  return (
                    <tr
                      key={row.userId}
                      data-testid={`costs-person-row-${row.userId}`}
                      onClick={() => navigate(personDrillRoute(row.userId))}
                      className="cursor-pointer transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-small text-muted whitespace-nowrap">
                        {row.rank}
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="min-w-0">
                          <Link
                            to={personDrillRoute(row.userId)}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 font-medium text-ink hover:text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded"
                          >
                            <span>{row.displayName}</span>
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted"
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                          </Link>
                          <p
                            title={row.email}
                            className="mt-0.5 max-w-[220px] truncate text-caption text-muted"
                          >
                            {row.email}
                          </p>
                        </div>
                      </td>
                      <td className="px-3.5 py-3">
                        <p className="text-body text-ink">{row.teamName}</p>
                        <p className="mt-0.5 text-caption text-muted">
                          {row.buName}
                          {row.costCenter ? ` · ${row.costCenter}` : ''}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <span className="font-semibold text-ink">
                          {formatMoneyTable(row.spendUsd)}
                        </span>
                        {isRollingRange ? (
                          <span className="mt-0.5 block text-caption text-muted">
                            This month: {formatMoneyTable(row.mtdSpendUsd)}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3">
                        {row.monthlyUncapped || row.effectiveLimitUsd <= 0 ? (
                          <span className="text-small text-muted">No cap</span>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex items-baseline justify-between gap-2 font-mono-tabular text-caption">
                              <span className="font-medium text-ink">
                                {formatPercent(row.utilizationPct, 0)}
                              </span>
                              <span className="text-muted">
                                of {formatMoneySummary(row.effectiveLimitUsd)}
                              </span>
                            </div>
                            <BudgetBar
                              utilizationPct={row.utilizationPct}
                              status={row.status}
                              compact
                              showTicks={false}
                            />
                            {statusLabel ? (
                              <span className={`block text-caption font-medium ${statusToneClass}`}>
                                {statusLabel}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3">
                        <p className="text-body text-ink">
                          {row.topModelName ?? 'Not used yet'}
                        </p>
                        {row.requestCount > 0 && row.cacheHitRatePct > 0 ? (
                          <p className="mt-0.5 font-mono-tabular text-caption text-muted">
                            {row.cacheHitRatePct.toFixed(0)}% cached
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap">
                        <span className="text-ink">
                          {row.requestCount.toLocaleString('en-US')}
                        </span>
                        <span className="mt-0.5 block text-caption text-muted">
                          {formatTokens(row.totalTokens)} tokens
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {data.total > pageSize || page > 1 ? (
            <PaginationBar
              page={data.page}
              pageSize={data.pageSize}
              total={data.total}
              totalPages={data.totalPages}
              itemLabel="people"
              onPageChange={setPage}
              onPageSizeChange={(next) => {
                setPageSize(next);
                setPage(1);
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
