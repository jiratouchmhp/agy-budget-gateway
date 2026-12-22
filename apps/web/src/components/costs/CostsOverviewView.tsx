import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScopeType, TelemetrySourceId } from '@agy/shared';
import { ChevronRight } from 'lucide-react';
import {
  getUsageAnalytics,
  type ExtendedTokenUsageAnalyticsResponse,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { formatPercent, formatTokens } from '../../utils/format';
import { LoadError, Skeleton, Stat, linkClass } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import {
  CostsBreakdownTable,
  type BreakdownTabId,
  type ChildSortOption,
} from './CostsBreakdownTable';
import { SpendByDayChart } from './SpendByDayChart';
import { UsagePatternsDisclosure } from './UsagePatternsDisclosure';
import {
  formatMoneySummary,
  type ProviderFilter,
} from './costsUtils';

interface CostsOverviewViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  provider: ProviderFilter;
  source: TelemetrySourceId;
  canViewRequests: boolean;
  onResolvedScopeName: (name: string | null) => void;
}

const VALID_BREAKDOWN_TABS = new Set<BreakdownTabId>(['children', 'model', 'surface', 'repo']);
const VALID_CHILD_SORTS = new Set<ChildSortOption>([
  'spend_desc',
  'tokens_desc',
  'requests_desc',
  'name_asc',
]);

function parseBreakdownTab(raw?: string): BreakdownTabId {
  return raw && VALID_BREAKDOWN_TABS.has(raw as BreakdownTabId)
    ? (raw as BreakdownTabId)
    : 'children';
}

function parseChildSort(raw?: string): ChildSortOption {
  return raw && VALID_CHILD_SORTS.has(raw as ChildSortOption)
    ? (raw as ChildSortOption)
    : 'spend_desc';
}

const OVERVIEW_CHILD_PAGE_SIZE = 10;

export function CostsOverviewView({
  scope,
  period,
  provider,
  source,
  canViewRequests,
  onResolvedScopeName,
}: CostsOverviewViewProps) {
  const { route, setParams } = useRoute();
  const breakdownTab = parseBreakdownTab(route.params.scope);
  const childSort = parseChildSort(route.params.action);
  const urlQ = route.params.q ?? '';

  const [childPage, setChildPage] = useState(1);
  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);

  const [data, setData] = useState<ExtendedTokenUsageAnalyticsResponse | null>(null);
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

  // Reset pagination when scope/period/filters change
  useEffect(() => {
    setChildPage(1);
  }, [scopeType, scopeId, periodRange, periodMonth, provider, source, urlQ, childSort]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    getUsageAnalytics(
      {
        scopeType,
        scopeId,
        range: periodMonth ? undefined : periodRange,
        month: periodMonth ?? undefined,
        source: source === 'all' ? undefined : source,
        provider: provider === 'all' ? undefined : provider,
        childSearch: urlQ || undefined,
        childSort,
        childPage,
        childPageSize: OVERVIEW_CHILD_PAGE_SIZE,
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
        setError(err instanceof Error ? err.message : 'Unable to load cost summary');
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
    provider,
    source,
    urlQ,
    childSort,
    childPage,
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

  const handleSelectTab = useCallback(
    (tab: BreakdownTabId) => {
      setParams({ scope: tab === 'children' ? undefined : tab }, { replace: true });
    },
    [setParams],
  );

  const handleSortChange = useCallback(
    (sort: ChildSortOption) => {
      setParams({ action: sort === 'spend_desc' ? undefined : sort }, { replace: true });
    },
    [setParams],
  );

  const handleDrillScope = useCallback(
    (nextType: ScopeType, nextId: string) => {
      setParams(
        { scopeType: nextType, scopeId: nextId, q: undefined, scope: undefined },
        { replace: false },
      );
    },
    [setParams],
  );

  const breadcrumbs = useMemo(
    () => (data?.scope.breadcrumbs && data.scope.breadcrumbs.length > 1 ? data.scope.breadcrumbs : []),
    [data?.scope.breadcrumbs],
  );

  if (loading && !data) {
    return (
      <div className="space-y-8" aria-busy="true">
        <div className="grid grid-cols-2 gap-6 border-y border-line py-5 lg:grid-cols-4">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <LoadError
        what="Cost summary"
        detail={error}
        onRetry={() => setReloadTick((n) => n + 1)}
      />
    );
  }

  if (!data) return null;

  const { summary, previousPeriod } = data;
  const prevSpend = previousPeriod?.spendUsd ?? 0;
  const deltaUsd = summary.totalUsd - prevSpend;
  const deltaPct = prevSpend > 0 ? (deltaUsd / prevSpend) * 100 : null;

  const isFiltered = provider !== 'all' || source !== 'all';

  const spendNote = (() => {
    if (isFiltered) {
      return summary.cacheSavingsUsd > 0
        ? `Filtered view · saved ${formatMoneySummary(summary.cacheSavingsUsd)} with caching`
        : 'Filtered view';
    }
    if (data.scope.monthlyUncapped) {
      return summary.cacheSavingsUsd > 0
        ? `No monthly cap · saved ${formatMoneySummary(summary.cacheSavingsUsd)} with caching`
        : 'No monthly cap';
    }
    if (data.scope.effectiveLimitUsd !== null && data.scope.effectiveLimitUsd > 0) {
      const pct = data.scope.utilizationPct ?? 0;
      return `of ${formatMoneySummary(data.scope.effectiveLimitUsd)} cap (${formatPercent(pct, 0)})`;
    }
    if (summary.cacheSavingsUsd > 0) {
      return `Saved ${formatMoneySummary(summary.cacheSavingsUsd)} with caching`;
    }
    return undefined;
  })();

  const spendTone = isFiltered
    ? 'plain'
    : !data.scope.monthlyUncapped && (data.scope.utilizationPct ?? 0) >= 100
      ? 'bad'
      : !data.scope.monthlyUncapped && (data.scope.utilizationPct ?? 0) >= 70
        ? 'watch'
        : 'plain';

  const changeValue =
    deltaPct !== null
      ? `${deltaUsd >= 0 ? '+' : '-'}${formatMoneySummary(Math.abs(deltaUsd))}`
      : summary.totalUsd > 0
        ? 'New spend'
        : 'No change';

  const changeNote =
    deltaPct !== null
      ? `${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(0)}% vs ${formatMoneySummary(prevSpend)}`
      : 'No spend in previous period';

  const changeTone = deltaPct !== null && deltaUsd < 0 ? 'good' : 'plain';

  const requestsNote = (() => {
    if (summary.requestCount === 0) return 'No requests yet';
    const parts: string[] = [];
    if (summary.downgradedCount > 0) {
      parts.push(`${summary.downgradedCount.toLocaleString('en-US')} cheaper model`);
    }
    if (summary.blockedCount > 0) {
      parts.push(`${summary.blockedCount.toLocaleString('en-US')} stopped`);
    }
    if (parts.length > 0) return parts.join(' · ');
    return `${formatTokens(summary.totalTokens)} tokens`;
  })();

  const perPersonValue =
    summary.activeUsersCount > 0
      ? formatMoneySummary(summary.avgCostPerActiveUserUsd)
      : 'Not used yet';

  const perPersonNote =
    summary.activeUsersCount > 0
      ? data.adoption?.provisionedUsersCount
        ? `${summary.activeUsersCount.toLocaleString('en-US')} of ${data.adoption.provisionedUsersCount.toLocaleString('en-US')} people active`
        : `${summary.activeUsersCount.toLocaleString('en-US')} active ${summary.activeUsersCount === 1 ? 'person' : 'people'}`
      : 'No active people in this period';

  return (
    <div className="space-y-8" data-testid="costs-overview">
      {error ? (
        <LoadError
          what="Latest cost summary"
          detail={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : null}

      {/* Drill-down breadcrumbs when narrowed below org */}
      {!scope.isDefault && breadcrumbs.length > 1 ? (
        <nav aria-label="Scope path" className="flex flex-wrap items-center gap-1.5 text-small text-muted">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={`${crumb.scopeType}-${crumb.scopeId}`} className="inline-flex items-center gap-1.5">
                {idx > 0 ? <ChevronRight className="size-3.5 text-muted" aria-hidden="true" /> : null}
                {isLast ? (
                  <span className="font-medium text-ink">{crumb.scopeName}</span>
                ) : (
                  <Link
                    to={{
                      page: 'costs',
                      view: 'overview',
                      params: {
                        scopeType: crumb.scopeType,
                        scopeId: crumb.scopeId,
                        month: route.params.month,
                        range: route.params.range,
                        source: route.params.source,
                        kind: route.params.kind,
                      },
                    }}
                    className={linkClass}
                  >
                    {crumb.scopeName}
                  </Link>
                )}
              </span>
            );
          })}
        </nav>
      ) : null}

      {/* Row of 4 Stat figures */}
      <section
        aria-label="Key figures"
        className="grid grid-cols-2 gap-6 rounded-xl border border-line bg-card p-5 shadow-[var(--shadow-ledger)] lg:grid-cols-4"
      >
        <Stat
          label={`Spend (${period.label.toLowerCase()})`}
          value={
            <span data-total-usd={summary.totalUsd}>
              {formatMoneySummary(summary.totalUsd)}
            </span>
          }
          note={spendNote}
          tone={spendTone}
        />
        <Stat
          label="Change vs previous period"
          value={changeValue}
          note={changeNote}
          tone={changeTone}
        />
        <Stat
          label="Requests"
          value={summary.requestCount.toLocaleString('en-US')}
          note={requestsNote}
        />
        <Stat
          label="Cost per active person"
          value={perPersonValue}
          note={perPersonNote}
        />
      </section>

      {/* Spend by day chart + token mix bar */}
      <div className="rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]">
        <SpendByDayChart
          dailySeries={data.dailySeries}
          previousDailySeries={data.previousDailySeries ?? data.previousPeriod?.dailySeries}
          tokenMix={summary}
          periodLabel={`${data.scope.scopeName} · ${period.label}`}
        />
      </div>

      {/* Tabbed breakdown table */}
      <CostsBreakdownTable
        activeTab={breakdownTab}
        onSelectTab={handleSelectTab}
        childScopeType={data.childScopeType}
        byChildScope={data.byChildScope}
        childPagination={data.childPagination}
        childSearchInput={searchInput}
        onChildSearchChange={handleSearchChange}
        childSort={childSort}
        onChildSortChange={handleSortChange}
        onChildPageChange={setChildPage}
        byModel={data.byModel}
        bySurface={data.bySurface}
        attribution={data.attribution}
        canViewRequests={canViewRequests}
        onDrillScope={handleDrillScope}
      />

      {/* Collapsed "When people use it" disclosure */}
      <UsagePatternsDisclosure
        hourlySeries={data.hourlySeries ?? []}
        activityHeatmap={data.activityHeatmap}
        engagement={data.engagement}
        forecast={data.forecast}
        reconciliation={data.reconciliation}
        timezone={data.timezone ?? 'UTC'}
      />
    </div>
  );
}
