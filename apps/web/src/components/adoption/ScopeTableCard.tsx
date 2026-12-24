import { describeScopes, formatClientSurfaceLabel, type ScopeType } from '@agy/shared';
import { Building2 } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse, UsageAnalyticsParams } from '../../api/client';
import { Link } from '../../router';
import { formatUsdSubtitle } from '../../utils/format';
import { sanitizePlainText } from '../finops/finopsFormat';
import { SearchField } from '../finops/SearchField';
import { PaginationBar } from '../PaginationBar';
import { Card } from '../ui/Card';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { Table, Th } from '../ui/Table';
import { formatMoney } from '../viz';

type ChildSort = NonNullable<UsageAnalyticsParams['childSort']>;

export interface ScopeTableState {
  search: string;
  onSearch: (value: string) => void;
  sort: ChildSort;
  onSort: (value: ChildSort) => void;
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSize: (size: number) => void;
}

const NAMES = {
  bu: { one: 'Unit', many: 'units', title: 'What each unit gets' },
  team: { one: 'Team', many: 'teams', title: 'What each team gets' },
  user: { one: 'Person', many: 'people', title: 'What each person spends' },
  surface: { one: 'App', many: 'apps', title: 'Which apps they use' },
} as const;

/** Units, teams, people or apps below the selected scope, paged by the server. */
export function ScopeTableCard({ data, table, span }: { data: ExtendedTokenUsageAnalyticsResponse; table: ScopeTableState; span: 7 | 12 }) {
  useColorVersion();
  const kind = data.childScopeType === 'bu' || data.childScopeType === 'team' || data.childScopeType === 'user' ? data.childScopeType : 'surface';
  const names = NAMES[kind];
  const grouped = kind === 'bu' || kind === 'team';
  const rows = data.byChildScope ?? [];
  const total = data.childPagination?.total ?? rows.length;
  const most = Math.max(0, ...rows.map((r) => r.totalUsd));

  return (
    <Card
      flush
      span={span}
      wide
      icon={Building2}
      title={names.title}
      finding={
        grouped && !table.search
          ? describeScopes(
              rows.map((r) => ({
                name: r.scopeName,
                activeUsers: r.activeUsersCount ?? 0,
                people: r.provisionedUsersCount ?? 0,
                usdPerActiveUser: r.avgSpendPerActiveUserUsd ?? 0,
              })),
            )
          : null
      }
      action={
        <span className="flex flex-wrap items-center gap-2">
          <SearchField value={table.search} onChange={table.onSearch} label={`Search ${names.many}`} placeholder={`Find ${names.many}`} className="w-36" />
          <select
            aria-label={`Sort ${names.many}`}
            value={table.sort}
            onChange={(e) => table.onSort(e.target.value as ChildSort)}
            className="ledger-input !w-auto"
          >
            <option value="spend_desc">Highest spend</option>
            <option value="requests_desc">Most requests</option>
            <option value="tokens_desc">Most tokens</option>
            <option value="name_asc">Name (A–Z)</option>
          </select>
        </span>
      }
      testId="adoption-breakdown-section"
    >
      {rows.length === 0 ? (
        <EmptyArt
          size="sm"
          scene={table.search ? 'search' : 'list'}
          title={`No ${names.many} found`}
          detail={table.search ? 'Try another name.' : 'They appear once people send requests.'}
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
              <Th>{grouped ? 'Started using it' : 'Compared with the highest'}</Th>
              {grouped ? <Th align="right">Per person</Th> : null}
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
              return (
                <tr key={r.scopeId}>
                  <td>
                    <span className="flex items-center gap-2.5">
                      {r.scopeType === 'user' ? (
                        <Face name={r.scopeName} />
                      ) : grouped ? (
                        <span aria-hidden="true" style={{ background: color }} className="size-[9px] shrink-0 rounded-[3px]" />
                      ) : null}
                      <span className="min-w-0">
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
                        {people > 0 ? `${active.toLocaleString('en-US')} of ${people.toLocaleString('en-US')} people` : 'No people yet'}
                      </span>
                    ) : null}
                    <span className="mt-1 block h-2 min-w-[76px] overflow-hidden rounded-full bg-well">
                      {pct > 0 ? <span style={{ width: `${Math.max(1, pct)}%`, background: color }} className="anim-grow-x block h-full rounded-full" /> : null}
                    </span>
                  </td>
                  {grouped ? (
                    <td className="text-right whitespace-nowrap font-mono-tabular text-mid">
                      {active > 0 ? formatMoney(r.avgSpendPerActiveUserUsd ?? 0) : 'Not used yet'}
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
