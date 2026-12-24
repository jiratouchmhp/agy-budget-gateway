import { useEffect, useMemo, useState } from 'react';
import { describeTopSpenders, type TelemetrySourceId } from '@agy/shared';
import { ChevronRight, Trophy, Users } from 'lucide-react';
import {
  getTopSpenders,
  type TopSpenderLeaderboardRow,
  type TopSpendersLeaderboardResponse,
  type TopSpendersParams,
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
import { LoadError, Skeleton } from '../ui/Page';
import type { SelectedPeriod, SelectedScope } from '../ui/ScopeBar';
import { Table, Th } from '../ui/Table';
import { formatCount, formatMoney } from '../viz';
import { TrendCell, type Trends } from './BreakdownTables';
import { PeopleSpreadChart } from './CostChartCard';
import { formatShare, formatTokenCount } from './costsUtils';
import { useAddressSearch, useSeries } from './hooks';
import { CapCell, FilterSelect, SearchBox } from './parts';
import type { Limits } from './periods';

type PeopleSort = NonNullable<TopSpendersParams['sortBy']>;

const SORTS: ReadonlyArray<{ value: PeopleSort; label: string }> = [
  { value: 'spend_desc', label: 'Highest spend' },
  { value: 'utilization_desc', label: 'Highest cap usage' },
  { value: 'tokens_desc', label: 'Most tokens' },
  { value: 'requests_desc', label: 'Most requests' },
  { value: 'name_asc', label: 'Name A–Z' },
];
const LIMITS: Limits = { warn: 70, cheaper: 90, stop: 100 };
const TOP = 5;

function BudgetChip({ row }: { row: TopSpenderLeaderboardRow }) {
  if (row.status === 'blocked') return <Chip tone="bad">Stopped</Chip>;
  if (row.status === 'downgraded') return <Chip tone="hot">Cheaper model</Chip>;
  if (row.status === 'alert') return <Chip tone="warn">Close to cap</Chip>;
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
  const sortBy = SORTS.find((s) => s.value === route.params.action)?.value ?? 'spend_desc';
  const [search, onSearch] = useAddressSearch();

  const { scopeType, scopeId } = scope;
  const { range, month } = period;
  const selection = [scopeType, scopeId, range, month, source, query, sortBy].join('|');
  const [paging, setPaging] = useState({ selection, page: 1 });
  const page = paging.selection === selection ? paging.page : 1;
  const [pageSize, setPageSize] = useState(25);

  const [data, setData] = useState<TopSpendersLeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    getTopSpenders(
      {
        scopeType,
        scopeId,
        range: month ? undefined : range,
        month: month ?? undefined,
        source: source === 'all' ? undefined : source,
        search: query || undefined,
        sortBy,
        page,
        pageSize,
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
  }, [scopeType, scopeId, range, month, source, query, sortBy, page, pageSize, attempt, onResolvedScopeName]);

  // The spread covers all usage, so with a source filter only the list is shown.
  const allSources = source === 'all';
  const oneDay = !month && range === '1d';
  const spread = useSeries(data && allSources ? ['people_spread'] : [], scope, period);
  const ids = useMemo(() => (data?.items ?? []).map((r) => r.userId), [data]);
  const daily = useSeries(allSources && !oneDay && ids.length > 0 ? ['spend_by_person'] : [], scope, period, ids);
  const trends: Trends = !allSources || oneDay || daily.error ? null : daily.data ? new Map((daily.data.spendByPerson ?? []).map((p) => [p.userId, p.values])) : undefined;

  const rolling = !month && range !== 'mtd';
  const openPerson = (userId: string): RouteInput => ({
    page: 'costs',
    view: 'overview',
    params: { scopeType: 'user', scopeId: userId, month: route.params.month, range: route.params.range, source: route.params.source },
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

  const spreadData = spread.data?.peopleSpread;
  const items = data.items ?? [];
  const topItems = (spreadData?.top ?? []).slice(0, TOP);
  const place = `${scope.label}, ${period.label.toLowerCase()}`;
  const sparsePeople = data.total <= 1 || (spreadData !== undefined && spreadData.activeCount <= 1);

  return (
    <div className="space-y-[18px]" data-testid="costs-people">
      {error ? <LoadError what="Latest list of people" detail={error} onRetry={retry} /> : null}

      <Grid>
        {allSources && !sparsePeople ? (
          <>
            <Card
              span={8}
              wide
              icon={Users}
              title="Spend per person"
              finding={spreadData ? describeTopSpenders(spreadData) : null}
              info="Each dot is one person, or a few when there are many. The further right, the more they spent. Every step on the scale is ten times the one before."
              testId="costs-people-spread"
            >
              <PeopleSpreadChart state={spread} height={196} place={place} header={spreadData && spreadData.activeCount > 2 ? <span className="text-small text-mid">Middle person: <b className="font-semibold text-ink">{formatMoney(spreadData.medianUsd)}</b></span> : <span />} />
            </Card>
            <Card span={4} wide icon={Trophy} title="Highest spenders" testId="costs-people-top">
              {spread.error ? (
                <LoadError what="Highest spenders" detail={spread.error} onRetry={spread.retry} />
              ) : !spreadData ? (
                <Skeleton className="h-52 w-full" />
              ) : topItems.length === 0 ? (
                <EmptyArt size="sm" scene="list" title="No spend yet" />
              ) : (
                <BarList
                  label="Highest spenders"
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
        ) : !sparsePeople && sortBy === 'spend_desc' && page === 1 && !query && items.some((r) => r.spendUsd > 0) ? (
          <Card span={12} icon={Trophy} title="Highest spenders" testId="costs-people-top">
            <BarList
              label="Highest spenders"
              items={items
                .filter((r) => r.spendUsd > 0)
                .slice(0, TOP)
                .map((r) => ({ id: r.userId, label: r.displayName, value: r.spendUsd, display: formatMoney(r.spendUsd), icon: <Face name={r.displayName} size={22} />, to: openPerson(r.userId) }))}
            />
          </Card>
        ) : null}

        <Card span={12} flush label="People" className={cn('transition-opacity duration-200', loading && 'opacity-70')}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <SearchBox
                testId="costs-people-search"
                label="Search people by name, email, team, or cost center"
                placeholder="Search name, email, team…"
                value={search}
                onChange={onSearch}
              />
              <FilterSelect
                testId="costs-people-sort"
                label="Sort people"
                value={sortBy}
                options={SORTS}
                onChange={(v) => setParams({ action: v === 'spend_desc' ? undefined : v }, { replace: true })}
              />
            </div>
            <p className="font-mono-tabular text-small text-mid">
              <b className="font-semibold text-ink">
                {formatCount(data.summary?.usersWithSpendCount ?? data.summary?.activeUsersCount ?? 0)}
              </b>{' '}
              with spend of {formatCount(data.total)}
              {(data.summary?.inactiveUsersCount ?? 0) > 0
                ? ` (${formatCount(data.summary!.inactiveUsersCount!)} inactive)`
                : data.total === 1
                  ? ' person'
                  : ' people'}
            </p>
          </div>

          {items.length === 0 ? (
            <EmptyArt
              size="sm"
              scene={query ? 'search' : 'list'}
              title={query ? 'Nobody matches your search' : 'No people here yet'}
              action={
                query ? (
                  <button type="button" onClick={() => onSearch('')} className="ledger-btn-secondary">
                    Clear search
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="People by spend"
              minWidth={960}
              footer={
                data.total > pageSize || page > 1 ? (
                  <PaginationBar
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    totalPages={data.totalPages}
                    itemLabel="people"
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
                  <Th align="right" className="w-12">
                    #
                  </Th>
                  <Th>Person</Th>
                  <Th>Team and unit</Th>
                  {trends === null ? null : <Th>Trend</Th>}
                  <Th align="right">Spend</Th>
                  <Th className="w-[14%]">{rolling || month ? 'Personal cap this month' : 'Personal cap'}</Th>
                  <Th>Top model</Th>
                  <Th align="right">Requests</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.userId} data-testid={`costs-person-row-${row.userId}`} onClick={() => navigate(openPerson(row.userId))} className="cursor-pointer">
                    <td className="text-right font-mono-tabular text-muted">{row.rank}</td>
                    <td>
                      <div className="flex items-center gap-2.5">
                        <Face name={row.displayName} />
                        <div className="min-w-0">
                          <Link
                            to={openPerson(row.userId)}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex max-w-[150px] items-center gap-1 rounded font-semibold text-secondary-ink hover:text-plot hover:underline max-sm:-my-2 max-sm:min-h-10"
                          >
                            <span className="truncate">{row.displayName}</span>
                            <ChevronRight className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                          </Link>
                          <p title={row.email} className="max-w-[150px] truncate text-caption text-muted">
                            {row.email}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td>
                      <p className="flex max-w-[155px] items-center gap-2 text-ink" title={row.teamName}>
                        <span aria-hidden="true" style={{ background: colorFor('unit', row.buId) }} className="size-2 shrink-0 rounded-[3px]" />
                        <span className="truncate">{row.teamName}</span>
                      </p>
                      <p className="max-w-[155px] truncate pl-4 text-caption text-muted" title={[row.buName, row.costCenter].filter(Boolean).join(' · ')}>
                        {[row.buName, row.costCenter].filter(Boolean).join(' · ')}
                      </p>
                    </td>
                    {trends === null ? null : (
                      <td>
                        <TrendCell trends={trends} id={row.userId} name={row.displayName} color={colorFor('unit', row.buId)} className="w-[84px]" />
                      </td>
                    )}
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      <span className="font-semibold text-secondary-ink">{formatMoney(row.spendUsd)}</span>
                      {rolling ? <span className="block text-caption text-muted">{formatMoney(row.mtdSpendUsd)} this month</span> : null}
                    </td>
                    <td>
                      <CapCell
                        name={row.displayName}
                        usedPct={row.utilizationPct || (row.effectiveLimitUsd > 0 ? (100 * row.mtdSpendUsd) / row.effectiveLimitUsd : 0)}
                        capUsd={row.monthlyUncapped || row.effectiveLimitUsd <= 0 ? null : row.effectiveLimitUsd}
                        limits={LIMITS}
                        status={<BudgetChip row={row} />}
                      />
                    </td>
                    <td>
                      {row.topModelName ? (
                        <div className="flex items-center gap-2">
                          <VendorMark provider={inferVendorFromModel(row.topModelId)} size={24} />
                          <div className="min-w-0">
                            <p className="max-w-[140px] truncate text-ink" title={row.topModelName}>
                              {row.topModelName}
                            </p>
                            {row.cacheHitRatePct > 0 ? <p className="text-caption text-muted">{formatShare(row.cacheHitRatePct)} from cache</p> : null}
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted">Not used yet</span>
                      )}
                    </td>
                    <td className="text-right font-mono-tabular whitespace-nowrap">
                      {formatCount(row.requestCount)}
                      <span className="block text-caption text-muted">{formatTokenCount(row.totalTokens)} tokens</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>
    </div>
  );
}
