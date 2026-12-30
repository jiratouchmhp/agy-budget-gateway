import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeTopSpenders, type BudgetStatus, type TelemetrySourceId } from '@agy/shared';
import { ChevronRight, Trophy, Users } from 'lucide-react';
import type {
  TopSpenderLeaderboardRow,
  TopSpendersLeaderboardResponse,
  TopSpendersParams,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import type { RouteInput } from '../../routes';
import { cn } from '../../utils/cn';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { PaginationBar } from '../PaginationBar';
import { BarList } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face, VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { Table, Th } from '../ui/Table';
import { formatCount, formatMoney, type PeopleBin } from '../viz';
import { TrendCell, type Trends } from './BreakdownTables';
import { PeopleSpreadChart } from './CostChartCard';
import {
  fetchTopSpendersWithPeriod,
  formatShare,
  formatTokenCount,
  getTelemetryUnavailableState,
  periodQueryParams,
  type TelemetryHealthLike,
} from './costsUtils';
import { useAddressSearch, useSeries } from './hooks';
import { CapCell, FilterPill, FilterSelect, SearchBox, UsageUnavailableBanner } from './parts';
import type { Limits } from './periods';

type PeopleSort = NonNullable<TopSpendersParams['sortBy']>;
type CapStatusFilter = 'all' | Exclude<BudgetStatus, 'healthy'>;

const SORTS: ReadonlyArray<{ value: PeopleSort; label: string }> = [
  { value: 'spend_desc', label: 'Highest spend' },
  { value: 'utilization_desc', label: 'Highest limit usage' },
  { value: 'tokens_desc', label: 'Most tokens' },
  { value: 'requests_desc', label: 'Most requests' },
  { value: 'name_asc', label: 'Name A–Z' },
];

const CAP_STATUS_OPTIONS: ReadonlyArray<{ id: CapStatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'alert', label: 'Near limit' },
  { id: 'downgraded', label: 'Downgraded' },
  { id: 'blocked', label: 'Limit reached' },
];

const LIMITS: Limits = { warn: 70, cheaper: 90, stop: 100 };
const TOP = 5;
const FILTER_FETCH_PAGE_SIZE = 200;

interface SpendBinRange {
  fromUsd: number;
  toUsd: number;
}

function parseSpendParam(raw?: string): SpendBinRange | null {
  if (!raw) return null;
  const parts = raw.split('-');
  if (parts.length !== 2) return null;
  const fromUsd = Number(parts[0]);
  const toUsd = Number(parts[1]);
  if (!Number.isFinite(fromUsd) || !Number.isFinite(toUsd) || fromUsd < 0 || toUsd < fromUsd) {
    return null;
  }
  return { fromUsd, toUsd };
}

function encodeSpendParam(bin: PeopleBin): string {
  const fmt = (n: number) => Number(n.toFixed(4)).toString();
  return `${fmt(bin.fromUsd)}-${fmt(bin.toUsd)}`;
}

function parseCapStatus(raw?: string): CapStatusFilter {
  if (raw === 'alert' || raw === 'downgraded' || raw === 'blocked') return raw;
  return 'all';
}

function capStatusLabel(status: CapStatusFilter): string {
  switch (status) {
    case 'alert':
      return 'Near limit';
    case 'downgraded':
      return 'Downgraded';
    case 'blocked':
      return 'Limit reached';
    default:
      return 'All';
  }
}

function sortPeopleRows(rows: readonly TopSpenderLeaderboardRow[], sortBy: PeopleSort): TopSpenderLeaderboardRow[] {
  const copy = [...rows];
  copy.sort((a, b) => {
    switch (sortBy) {
      case 'utilization_desc':
        return b.utilizationPct - a.utilizationPct || b.spendUsd - a.spendUsd;
      case 'tokens_desc':
        return b.totalTokens - a.totalTokens || b.spendUsd - a.spendUsd;
      case 'requests_desc':
        return b.requestCount - a.requestCount || b.spendUsd - a.spendUsd;
      case 'name_asc':
        return a.displayName.localeCompare(b.displayName);
      case 'spend_desc':
      default:
        return b.spendUsd - a.spendUsd || a.rank - b.rank;
    }
  });
  return copy;
}

function BudgetChip({ row }: { row: TopSpenderLeaderboardRow }) {
  if (row.status === 'blocked') return <Chip tone="bad">Limit reached</Chip>;
  if (row.status === 'downgraded') return <Chip tone="hot">Downgraded</Chip>;
  if (row.status === 'alert') return <Chip tone="warn">Near limit</Chip>;
  return null;
}

interface CostsPeopleViewProps {
  scope: SelectedScope;
  period: SelectedPeriod;
  source: TelemetrySourceId;
  onResolvedScopeName: (name: string | null) => void;
}

export function CostsPeopleView({ scope, period, source, onResolvedScopeName }: CostsPeopleViewProps) {
  const { route, navigate, setParams } = useRoute();
  useColorVersion();
  const query = route.params.q ?? '';
  const explicitSort = SORTS.find((s) => s.value === route.params.action)?.value;
  const sortBy: PeopleSort = explicitSort ?? 'spend_desc';
  const capStatus = parseCapStatus(route.params.status);
  const spendRange = useMemo(() => parseSpendParam(route.params.spend), [route.params.spend]);
  const [search, onSearch] = useAddressSearch();

  const { scopeType, scopeId } = scope;
  const { range, month, from, to, isCustomRange } = period;
  const hasClientFilter = spendRange !== null || capStatus !== 'all';

  const selection = [scopeType, scopeId, range, month, from, to, source, query, sortBy, capStatus, route.params.spend ?? ''].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;
  const [pageSize, setPageSize] = useState(25);

  const [data, setData] = useState<TopSpendersLeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((n) => n + 1);

  // When filtering by cap status without an explicit sort, ask the server for highest cap usage first
  // so stopped/downgraded/alerted users surface cleanly even in large 1,000+ user organizations.
  const requestSortBy: PeopleSort =
    capStatus !== 'all' && !explicitSort ? 'utilization_desc' : sortBy;
  const requestPage = hasClientFilter ? 1 : page;
  const requestPageSize = hasClientFilter ? FILTER_FETCH_PAGE_SIZE : pageSize;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchTopSpendersWithPeriod(
      {
        scopeType,
        scopeId,
        ...periodQueryParams(period),
        source: source === 'all' ? undefined : source,
        search: query || undefined,
        sortBy: requestSortBy,
        page: requestPage,
        pageSize: requestPageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
        onResolvedScopeName(scopeType === 'user' ? res.scope.scopeName.replace(/ \([^()]*@[^()]*\)$/, '') : null);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Please try again.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [
    scopeType,
    scopeId,
    range,
    month,
    from,
    to,
    isCustomRange,
    source,
    query,
    requestSortBy,
    requestPage,
    requestPageSize,
    attempt,
    onResolvedScopeName,
  ]);

  const telemetry = getTelemetryUnavailableState(data as TelemetryHealthLike | null);
  const oneDay = !month && !isCustomRange && range === '1d';
  const seriesFilters = useMemo(() => ({ source }), [source]);
  const spread = useSeries(data && !telemetry.unavailable ? ['people_spread'] : [], scope, period, undefined, seriesFilters);
  const spreadData = spread.data?.peopleSpread;

  const selectedBinIndex = useMemo(() => {
    if (!spendRange || !spreadData) return null;
    const idx = spreadData.bins.findIndex(
      (b) =>
        Math.abs(b.fromUsd - spendRange.fromUsd) <= Math.max(0.001, b.fromUsd * 0.01) &&
        Math.abs(b.toUsd - spendRange.toUsd) <= Math.max(0.001, b.toUsd * 0.01),
    );
    return idx >= 0 ? idx : null;
  }, [spendRange, spreadData]);

  const handleSelectBin = useCallback(
    (bin: PeopleBin, index: number) => {
      const next = index === selectedBinIndex ? undefined : encodeSpendParam(bin);
      setParams({ spend: next }, { replace: true });
    },
    [selectedBinIndex, setParams],
  );

  const filteredItems = useMemo(() => {
    const raw = data?.items ?? [];
    if (!hasClientFilter) return raw;
    const lastBinIdx = spreadData ? spreadData.bins.length - 1 : -1;
    const isTopBin = selectedBinIndex !== null && selectedBinIndex === lastBinIdx;
    const matched = raw.filter((row) => {
      if (capStatus !== 'all' && row.status !== capStatus) return false;
      if (spendRange) {
        if (row.spendUsd < spendRange.fromUsd) return false;
        if (!isTopBin && row.spendUsd > spendRange.toUsd) return false;
      }
      return true;
    });
    return requestSortBy !== sortBy ? sortPeopleRows(matched, sortBy) : matched;
  }, [data?.items, hasClientFilter, capStatus, spendRange, spreadData, selectedBinIndex, requestSortBy, sortBy]);

  const visibleItems = useMemo(() => {
    if (!hasClientFilter) return filteredItems;
    const start = (page - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, hasClientFilter, page, pageSize]);

  const effectiveTotal = hasClientFilter ? filteredItems.length : (data?.total ?? 0);
  const effectiveTotalPages = hasClientFilter
    ? Math.max(1, Math.ceil(filteredItems.length / pageSize))
    : (data?.totalPages ?? 1);
  const effectivePage = Math.min(page, effectiveTotalPages);

  const ids = useMemo(() => visibleItems.map((r) => r.userId), [visibleItems]);
  const daily = useSeries(
    !oneDay && !telemetry.unavailable && ids.length > 0 ? ['spend_by_person'] : [],
    scope,
    period,
    ids,
    seriesFilters,
  );
  const trends: Trends =
    oneDay || daily.error
      ? null
      : daily.data
        ? new Map((daily.data.spendByPerson ?? []).map((p) => [p.userId, p.values]))
        : undefined;

  const rolling = !month && (isCustomRange || range !== 'mtd');
  const openPerson = (userId: string): RouteInput => ({
    page: 'costs',
    view: 'overview',
    params: {
      scopeType: 'user',
      scopeId: userId,
      month: route.params.month,
      range: route.params.range,
      from: route.params.from,
      to: route.params.to,
      source: route.params.source,
    },
  });

  if (!data) {
    if (error) return <LoadError what="People" detail={error} onRetry={retry} />;
    return (
      <div className="space-y-[18px]" aria-busy="true">
        <Skeleton className="h-[290px] w-full rounded-2xl" />
        <Skeleton className="h-96 w-full rounded-2xl" />
      </div>
    );
  }

  if (telemetry.unavailable) {
    return (
      <div className="space-y-[18px]" data-testid="costs-people">
        <UsageUnavailableBanner
          title={telemetry.title}
          detail={telemetry.detail}
          onRetry={retry}
          testId="costs-people-unavailable"
        />
      </div>
    );
  }

  const topItems = (spreadData?.top ?? []).slice(0, TOP);
  const place = `${scope.label}, ${period.label.toLowerCase()}`;
  const sparsePeople = data.total <= 1 || (spreadData !== undefined && spreadData.activeCount <= 1);
  const hasAnyFilter = Boolean(query || spendRange || capStatus !== 'all');
  const clearAllFilters = () =>
    setParams({ q: undefined, spend: undefined, status: undefined }, { replace: true });

  return (
    <div className="space-y-[18px]" data-testid="costs-people">
      {error ? <LoadError what="Latest list of people" detail={error} onRetry={retry} /> : null}
      {telemetry.partial ? (
        <UsageUnavailableBanner
          title={telemetry.title}
          detail={telemetry.detail}
          onRetry={retry}
          testId="costs-people-degraded"
        />
      ) : null}

      <Grid>
        {!sparsePeople ? (
          <>
            <Card
              span={8}
              wide
              icon={Users}
              title="Spend per user"
              finding={spreadData ? describeTopSpenders(spreadData) : null}
              info="Shows spend distribution across active users. Select any spend range to filter the table below."
              testId="costs-people-spread"
            >
              <PeopleSpreadChart
                state={spread}
                height={196}
                place={place}
                onSelect={handleSelectBin}
                selected={selectedBinIndex}
                header={
                  spreadData && spreadData.activeCount > 2 ? (
                    <span className="text-small text-mid">
                      Median: <b className="font-semibold text-ink">{formatMoney(spreadData.medianUsd)}</b>
                      <span className="ml-2 text-caption text-muted">Select a range to filter</span>
                    </span>
                  ) : (
                    <span />
                  )
                }
              />
            </Card>
            <Card span={4} wide icon={Trophy} title="Top spenders" testId="costs-people-top">
              {spread.error ? (
                <LoadError what="Top spenders" detail={spread.error} onRetry={spread.retry} />
              ) : !spreadData ? (
                <Skeleton className="h-52 w-full" />
              ) : topItems.length === 0 ? (
                <EmptyArt size="sm" scene="list" title="No spend yet" />
              ) : (
                <BarList
                  label="Top spenders"
                  items={topItems.map((p) => ({
                    id: p.userId,
                    label: p.displayName,
                    value: p.spendUsd,
                    display: formatMoney(p.spendUsd),
                    right: spreadData.totalUsd > 0 ? formatShare((100 * p.spendUsd) / spreadData.totalUsd) : undefined,
                    icon: <Face name={p.displayName} size={22} />,
                    to: p.displayName === 'Removed person' ? undefined : openPerson(p.userId),
                  }))}
                />
              )}
            </Card>
          </>
        ) : null}

        <Card span={12} flush label="People" className={cn('transition-opacity duration-200', loading && 'opacity-70')}>
          <div className="flex flex-wrap items-center justify-between gap-2 px-[18px] py-3.5">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <SearchBox
                testId="costs-people-search"
                label="Search people by name, email, team, or cost center"
                placeholder="Search people…"
                value={search}
                onChange={onSearch}
                className="sm:w-44 min-[1400px]:w-52"
              />
              <FilterSelect
                testId="costs-people-sort"
                label="Sort people"
                value={sortBy}
                options={SORTS}
                onChange={(v) => setParams({ action: v === 'spend_desc' ? undefined : v }, { replace: true })}
                className="sm:max-w-[144px]"
              />
              <Segmented
                label="Cap status filter"
                testId="costs-people-cap-status"
                value={capStatus}
                onChange={(next) => setParams({ status: next === 'all' ? undefined : next }, { replace: true })}
                options={CAP_STATUS_OPTIONS}
              />
            </div>
            <p className="font-mono-tabular text-small whitespace-nowrap text-mid">
              {hasClientFilter ? (
                <>
                  <b className="font-semibold text-ink">{formatCount(effectiveTotal)}</b>{' '}
                  {effectiveTotal === 1 ? 'person' : 'people'} matching
                  {data.total > FILTER_FETCH_PAGE_SIZE ? (
                    <span className="text-caption text-muted"> (within top {FILTER_FETCH_PAGE_SIZE})</span>
                  ) : null}
                </>
              ) : (
                <>
                  <b className="font-semibold text-ink">
                    {formatCount(data.summary?.usersWithSpendCount ?? data.summary?.activeUsersCount ?? 0)}
                  </b>{' '}
                  with spend of {formatCount(data.total)}
                  {(data.summary?.inactiveUsersCount ?? 0) > 0
                    ? ` (${formatCount(data.summary!.inactiveUsersCount!)} inactive)`
                    : data.total === 1
                      ? ' person'
                      : ' people'}
                </>
              )}
            </p>
          </div>

          {spendRange || capStatus !== 'all' ? (
            <div className="flex flex-wrap items-center gap-2 px-[18px] pb-3">
              {spendRange ? (
                <FilterPill
                  name="Spend"
                  value={`${formatMoney(spendRange.fromUsd)} to ${formatMoney(spendRange.toUsd)}`}
                  onRemove={() => setParams({ spend: undefined }, { replace: true })}
                  testId="costs-people-spend-pill"
                />
              ) : null}
              {capStatus !== 'all' ? (
                <FilterPill
                  name="Cap status"
                  value={capStatusLabel(capStatus)}
                  onRemove={() => setParams({ status: undefined }, { replace: true })}
                  testId="costs-people-status-pill"
                />
              ) : null}
            </div>
          ) : null}

          {visibleItems.length === 0 ? (
            <EmptyArt
              size="sm"
              scene={hasAnyFilter ? 'search' : 'list'}
              title={hasAnyFilter ? 'No matching users' : 'No user activity yet'}
              action={
                hasAnyFilter ? (
                  <button type="button" onClick={clearAllFilters} className="ledger-btn-secondary">
                    Clear filters
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="Users by spend"
              minWidth={840}
              className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
              footer={
                effectiveTotal > pageSize || effectivePage > 1 ? (
                  <PaginationBar
                    page={hasClientFilter ? effectivePage : data.page}
                    pageSize={hasClientFilter ? pageSize : data.pageSize}
                    total={effectiveTotal}
                    totalPages={effectiveTotalPages}
                    itemLabel="users"
                    onPageChange={(next) => setPaging({ selection, page: next })}
                    onPageSizeChange={(next) => {
                      setPageSize(next);
                      setPaging({ selection, page: 1 });
                    }}
                  />
                ) : undefined
              }
            >
              <thead>
                <tr>
                  <Th align="right" className="w-9">
                    #
                  </Th>
                  <Th>User</Th>
                  <Th>Team</Th>
                  {trends === null ? null : <Th>Trend</Th>}
                  <Th align="right">Spend</Th>
                  <Th>Daily allowance &amp; status</Th>
                  <Th>Top model</Th>
                  <Th align="right" className="max-[1379px]:hidden">
                    Requests
                  </Th>
                </tr>
              </thead>
              <tbody>
                {visibleItems.map((row) => {
                  const unitDetail = [row.buName, row.costCenter].filter(Boolean).join(' · ');
                  return (
                  <tr key={row.userId} data-testid={`costs-person-row-${row.userId}`} onClick={() => navigate(openPerson(row.userId))} className="cursor-pointer">
                    <td className="text-right font-mono-tabular text-muted">{row.rank}</td>
                    <td>
                      <div className="flex items-center gap-2">
                        <Face name={row.displayName} />
                        <div className="min-w-0">
                          <Link
                            to={openPerson(row.userId)}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex max-w-[175px] items-center gap-1 rounded font-semibold text-secondary-ink hover:text-plot hover:underline max-sm:-my-2 max-sm:min-h-10 min-[1400px]:max-w-[190px]"
                          >
                            <span className="truncate">{row.displayName}</span>
                            <ChevronRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                          </Link>
                          <p title={row.email} className="max-w-[175px] truncate text-caption text-muted min-[1400px]:max-w-[190px]">
                            {row.email}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td>
                      <p className="flex max-w-[170px] items-center gap-2 text-ink min-[1400px]:max-w-[185px]" title={row.teamName}>
                        <span aria-hidden="true" style={{ background: colorFor('unit', row.buId) }} className="size-2 shrink-0 rounded-[3px]" />
                        <span className="truncate">{row.teamName}</span>
                      </p>
                      <p className="max-w-[170px] truncate pl-4 text-caption text-muted min-[1400px]:max-w-[185px]" title={unitDetail}>
                        {row.buName || row.costCenter}
                      </p>
                    </td>
                    {trends === null ? null : (
                      <td>
                        <TrendCell trends={trends} id={row.userId} name={row.displayName} color={colorFor('unit', row.buId)} className="w-[68px] min-[1400px]:w-[76px]" />
                      </td>
                    )}
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className="font-semibold text-secondary-ink">{formatMoney(row.spendUsd)}</span>
                      {rolling ? <span className="block text-caption text-muted">{formatMoney(row.mtdSpendUsd)} this month</span> : null}
                      <span className="block text-caption text-muted min-[1380px]:hidden">
                        {formatCount(row.requestCount)} {row.requestCount === 1 ? 'req' : 'reqs'}
                      </span>
                    </td>
                    <td>
                      {row.monthlyUncapped || row.effectiveLimitUsd <= 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <BudgetChip row={row} />
                          {row.status === 'healthy' ? (
                            <span className="text-small text-muted">Daily allowance · on track</span>
                          ) : null}
                        </div>
                      ) : (
                        <CapCell
                          name={row.displayName}
                          usedPct={row.utilizationPct || (row.effectiveLimitUsd > 0 ? (100 * row.mtdSpendUsd) / row.effectiveLimitUsd : 0)}
                          capUsd={row.effectiveLimitUsd}
                          limits={LIMITS}
                          status={<BudgetChip row={row} />}
                        />
                      )}
                    </td>
                    <td>
                      {row.topModelName ? (
                        <div className="flex items-center gap-2">
                          <VendorMark provider={inferVendorFromModel(row.topModelId)} size={22} />
                          <div className="min-w-0">
                            <p className="max-w-[136px] truncate text-ink min-[1400px]:max-w-[155px]" title={row.topModelName}>
                              {row.topModelName}
                            </p>
                            {row.cacheHitRatePct > 0 ? <p className="text-caption text-muted">{formatShare(row.cacheHitRatePct)} cache hit</p> : null}
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap max-[1379px]:hidden">
                      {formatCount(row.requestCount)}
                      <span className="block text-caption text-muted">{formatTokenCount(row.totalTokens)} tokens</span>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>
    </div>
  );
}
