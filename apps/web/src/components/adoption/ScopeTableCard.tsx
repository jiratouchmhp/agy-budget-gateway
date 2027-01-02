import { useMemo } from 'react';
import { describeScopes, type ScopeType } from '@agy/shared';
import { Building2, X } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse, UsageAnalyticsParams } from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import { formatUsdSubtitle } from '../../utils/format';
import { formatClientSurfaceLabel } from '../costs/costsUtils';
import { sanitizePlainText } from '../finops/finopsFormat';
import { SearchField } from '../finops/SearchField';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { Table, Th } from '../ui/Table';
import { formatMoney } from '../viz';
import type { DepthFilter, DepthGroup } from './DepthCard';

export type ServerChildSort = NonNullable<UsageAnalyticsParams['childSort']>;
export type ChildTableSort = ServerChildSort | 'adoption_desc' | 'spend_per_active_desc';

export function toServerChildSort(sort: ChildTableSort): ServerChildSort {
  if (sort === 'adoption_desc' || sort === 'spend_per_active_desc') return 'spend_desc';
  return sort;
}

export interface ScopeTableState {
  search: string;
  onSearch: (value: string) => void;
  sort: ChildTableSort;
  onSort: (value: ChildTableSort) => void;
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}

type ChildRow = NonNullable<ExtendedTokenUsageAnalyticsResponse['byChildScope']>[number];

const NAMES = {
  bu: { one: 'Business unit', many: 'business units', title: 'Adoption by business unit' },
  team: { one: 'Team', many: 'teams', title: 'Adoption by team' },
  user: { one: 'User', many: 'users', title: 'Spend by user' },
  surface: { one: 'Client', many: 'clients', title: 'Usage by client' },
} as const;

const DEPTH_BADGE: Record<DepthGroup, { label: string; tone: 'plain' | 'warn' | 'good' }> = {
  dormant: { label: 'Dormant', tone: 'plain' },
  occasional: { label: 'Occasional', tone: 'warn' },
  regular: { label: 'Regular', tone: 'good' },
};

export function classifyScopeRowDepth(row: ChildRow, grouped: boolean): DepthGroup {
  if (grouped) {
    const active = row.activeUsersCount ?? 0;
    if (active <= 0) return 'dormant';
    const perActive = row.avgSpendPerActiveUserUsd ?? row.totalUsd / active;
    return perActive < 10 ? 'occasional' : 'regular';
  }
  if (row.totalUsd <= 0) return 'dormant';
  return row.totalUsd < 10 ? 'occasional' : 'regular';
}

export function matchesDepthFilter(row: ChildRow, grouped: boolean, filter: DepthFilter): boolean {
  const rowGroup = classifyScopeRowDepth(row, grouped);
  if (filter.kind === 'group') {
    return rowGroup === filter.group;
  }
  const metric = grouped
    ? (row.activeUsersCount ?? 0) > 0
      ? (row.avgSpendPerActiveUserUsd ?? row.totalUsd / (row.activeUsersCount ?? 1))
      : 0
    : row.totalUsd;
  if (filter.id === 'zero') {
    return grouped ? (row.activeUsersCount ?? 0) <= 0 : metric <= 0;
  }
  if (metric <= 0) return false;
  if (filter.maxUsd === null) return metric >= filter.minUsd;
  return metric >= filter.minUsd && metric < filter.maxUsd;
}

/** Units, teams, people or apps below the selected scope, paged by the server. */
export function ScopeTableCard({
  data,
  table,
  span,
  depthFilter,
  onClearDepthFilter,
}: {
  data: ExtendedTokenUsageAnalyticsResponse;
  table: ScopeTableState;
  span: 7 | 12;
  depthFilter?: DepthFilter | null;
  onClearDepthFilter?: () => void;
}) {
  useColorVersion();
  const kind = data.childScopeType === 'bu' || data.childScopeType === 'team' || data.childScopeType === 'user' ? data.childScopeType : 'surface';
  const names = NAMES[kind];
  const grouped = kind === 'bu' || kind === 'team';
  const rawRows = data.byChildScope ?? [];

  const sortedRows = useMemo(() => {
    const list = [...rawRows];
    if (grouped && table.sort === 'adoption_desc') {
      list.sort((a, b) => {
        const aProv = a.provisionedUsersCount ?? 0;
        const bProv = b.provisionedUsersCount ?? 0;
        const aRate = aProv > 0 ? (a.activeUsersCount ?? 0) / aProv : -1;
        const bRate = bProv > 0 ? (b.activeUsersCount ?? 0) / bProv : -1;
        return bRate - aRate || (b.activeUsersCount ?? 0) - (a.activeUsersCount ?? 0) || b.totalUsd - a.totalUsd;
      });
    } else if (grouped && table.sort === 'spend_per_active_desc') {
      list.sort((a, b) => {
        const aAct = a.activeUsersCount ?? 0;
        const bAct = b.activeUsersCount ?? 0;
        const aAvg = aAct > 0 ? (a.avgSpendPerActiveUserUsd ?? a.totalUsd / aAct) : -1;
        const bAvg = bAct > 0 ? (b.avgSpendPerActiveUserUsd ?? b.totalUsd / bAct) : -1;
        return bAvg - aAvg || b.totalUsd - a.totalUsd;
      });
    }
    return list;
  }, [rawRows, grouped, table.sort]);

  const rows = useMemo(() => {
    if (!depthFilter) return sortedRows;
    return sortedRows.filter((r) => matchesDepthFilter(r, grouped, depthFilter));
  }, [sortedRows, grouped, depthFilter]);

  const total = data.childPagination?.total ?? rawRows.length;
  const most = Math.max(0, ...rows.map((r) => r.totalUsd));

  return (
    <Card
      flush
      span={span}
      wide
      icon={Building2}
      title={names.title}
      finding={
        grouped && !table.search && !depthFilter
          ? describeScopes(
              sortedRows.map((r) => ({
                name: r.scopeName,
                activeUsers: r.activeUsersCount ?? 0,
                people: r.provisionedUsersCount ?? 0,
                usdPerActiveUser: r.avgSpendPerActiveUserUsd ?? 0,
              })),
            )
          : depthFilter
            ? `Showing **${rows.length.toLocaleString('en-US')}** of ${sortedRows.length.toLocaleString('en-US')} ${names.many} matching **${depthFilter.label}**.`
            : null
      }
      testId="adoption-breakdown-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-[18px] pb-3.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <SearchField
            value={table.search}
            onChange={table.onSearch}
            label={`Search ${names.many}`}
            placeholder={`Search ${names.many}…`}
            className="w-full sm:w-56"
          />
          {depthFilter && onClearDepthFilter ? (
            <button
              type="button"
              data-testid="adoption-scope-depth-pill"
              onClick={onClearDepthFilter}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-accent-subtle px-2.5 text-caption font-semibold text-plot transition-colors hover:brightness-95"
            >
              <span>Band: {depthFilter.label}</span>
              <X className="size-3" strokeWidth={2.25} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <select
          aria-label={`Sort ${names.many}`}
          data-testid="adoption-scope-sort"
          value={table.sort}
          onChange={(e) => table.onSort(e.target.value as ChildTableSort)}
          className="ledger-input !w-auto shrink-0"
        >
          <option value="spend_desc">Highest spend</option>
          {grouped ? <option value="adoption_desc">Adoption rate</option> : null}
          {grouped ? <option value="spend_per_active_desc">Spend per active user</option> : null}
          <option value="requests_desc">Most requests</option>
          <option value="tokens_desc">Most tokens</option>
          <option value="name_asc">Name (A–Z)</option>
        </select>
      </div>
      {rows.length === 0 ? (
        <EmptyArt
          size="sm"
          scene={table.search || depthFilter ? 'search' : 'list'}
          title={depthFilter ? `No ${names.many} in "${depthFilter.label}"` : `No ${names.many} found`}
          detail={
            depthFilter
              ? 'Select another spend band above or clear the band filter to see all rows.'
              : table.search
                ? 'Try another name.'
                : 'They appear once requests are recorded.'
          }
          action={
            depthFilter && onClearDepthFilter ? (
              <button type="button" onClick={onClearDepthFilter} className="ledger-btn-secondary">
                Show all {names.many}
              </button>
            ) : undefined
          }
        />
      ) : (
        <Table
          bare
          label={names.title}
          minWidth={grouped ? 490 : 400}
          className={span === 7 ? '[&_td]:px-2.5! [&_th]:px-2.5!' : undefined}
          footer={
            total > table.pageSize ? (
              <PaginationBar
                page={table.page}
                pageSize={table.pageSize}
                total={total}
                totalPages={data.childPagination?.totalPages ?? 1}
                onPageChange={table.onPage}
                onPageSizeChange={table.onPageSize}
                itemLabel={names.many}
              />
            ) : undefined
          }
        >
          <thead>
            <tr>
              <Th>{names.one}</Th>
              <Th>{grouped ? 'Adoption' : 'Relative spend'}</Th>
              {grouped ? <Th align="right">Avg per active user</Th> : null}
              <Th align="right">Requests</Th>
              <Th align="right">Spend</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const active = r.activeUsersCount ?? 0;
              const people = r.provisionedUsersCount ?? 0;
              const color = grouped ? colorFor('unit', r.scopeId) : 'var(--viz-1)';
              const pct = grouped ? (people > 0 ? (100 * active) / people : 0) : most > 0 ? (100 * r.totalUsd) / most : 0;
              const email = r.scopeType === 'user' && Boolean(r.subtitle?.includes('@'));
              const depthBadge = DEPTH_BADGE[classifyScopeRowDepth(r, grouped)];
              return (
                <tr key={r.scopeId} className={cn(depthFilter && 'bg-accent-subtle/20')}>
                  <td>
                    <span className="flex items-center gap-2.5">
                      {r.scopeType === 'user' ? (
                        <Face name={r.scopeName} />
                      ) : grouped ? (
                        <span aria-hidden="true" style={{ background: color }} className="size-[9px] shrink-0 rounded-[3px]" />
                      ) : null}
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-1.5">
                          {r.scopeType === 'surface' ? (
                            <span className="font-semibold text-ink">{formatClientSurfaceLabel(r.scopeName)}</span>
                          ) : (
                            <Link
                              to={{ page: 'adoption', params: { scopeType: r.scopeType as ScopeType, scopeId: r.scopeId } }}
                              className="rounded font-semibold text-ink underline-offset-2 hover:text-plot hover:underline max-sm:-my-2 max-sm:inline-flex max-sm:min-h-10 max-sm:items-center"
                            >
                              {r.scopeName}
                            </Link>
                          )}
                          {depthFilter ? <Chip tone={depthBadge.tone}>{depthBadge.label}</Chip> : null}
                        </span>
                        {r.subtitle && r.scopeType === 'user' ? (
                          <span title={email ? r.subtitle : undefined} className={`block text-caption text-muted ${email ? 'max-w-[260px] truncate' : ''}`}>
                            {email ? r.subtitle : sanitizePlainText(r.subtitle)}
                          </span>
                        ) : null}
                      </span>
                    </span>
                  </td>
                  <td className="w-[26%]">
                    {grouped ? (
                      <span className="block text-caption whitespace-nowrap text-mid">
                        {people > 0
                          ? `${active.toLocaleString('en-US')} of ${people.toLocaleString('en-US')} (${Math.round(pct)}%)`
                          : 'No provisioned users'}
                      </span>
                    ) : null}
                    <span className="mt-1 block h-2 min-w-[76px] overflow-hidden rounded-full bg-well">
                      {pct > 0 ? <span style={{ width: `${Math.max(1, pct)}%`, background: color }} className="anim-grow-x block h-full rounded-full" /> : null}
                    </span>
                  </td>
                  {grouped ? (
                    <td className="text-right whitespace-nowrap font-mono-tabular text-mid">
                      {active > 0 ? formatMoney(r.avgSpendPerActiveUserUsd ?? 0) : '—'}
                    </td>
                  ) : null}
                  <td className="text-right font-mono-tabular text-mid">{r.requestCount.toLocaleString('en-US')}</td>
                  <td title={formatUsdSubtitle(r.totalUsd, 2) ?? undefined} className="text-right whitespace-nowrap font-mono-tabular font-semibold text-ink">
                    {formatMoney(r.totalUsd)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
