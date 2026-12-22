import { useMemo } from 'react';
import type { DisplayCurrency, ScopeType } from '@agy/shared';
import { Search } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatPercent, formatTokens, formatUsdSubtitle } from '../../utils/format';
import {
  formatSummaryMoney,
  formatTableMoney,
  formatUnitMoney,
  formatWholeMoney,
  sanitizePlainText,
} from '../finops/finopsFormat';
import { PaginationBar } from '../PaginationBar';
import { EmptyNote, Section, Skeleton, Stat, linkClass } from '../ui/Page';

export interface ActiveWindowSnapshot {
  activeUsers: number;
  provisionedUsers: number;
  adoptionRatePct: number;
}

export function AdoptionPeopleView({
  data,
  active7d,
  active28d,
  windowsLoading,
  periodLabel,
  displayCurrency,
  exchangeRateToUsd,
  childSearch,
  onChildSearchChange,
  childSort,
  onChildSortChange,
  childPage,
  childPageSize,
  onChildPageChange,
  onChildPageSizeChange,
}: {
  data: ExtendedTokenUsageAnalyticsResponse;
  active7d: ActiveWindowSnapshot | null;
  active28d: ActiveWindowSnapshot | null;
  windowsLoading: boolean;
  periodLabel: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  childSearch: string;
  onChildSearchChange: (val: string) => void;
  childSort: 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc';
  onChildSortChange: (val: 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc') => void;
  childPage: number;
  childPageSize: number;
  onChildPageChange: (page: number) => void;
  onChildPageSizeChange: (size: number) => void;
}) {
  const { access } = useSession();

  const fmtSummary = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtWhole = (usd: number) => formatWholeMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtTable = (usd: number) => formatTableMoney(usd, displayCurrency, exchangeRateToUsd);
  const fmtUnit = (usd: number) => formatUnitMoney(usd, displayCurrency, exchangeRateToUsd);

  const { summary, adoption, roi, aiCoeOutcomes, scope } = data;
  const isUserScope = scope.scopeType === 'user';
  const hasRequests = summary.requestCount > 0;
  const provisionedCount = adoption?.provisionedUsersCount ?? 0;
  const activeCount = adoption?.activeUsersCount ?? summary.activeUsersCount;

  // Usage depth derived transparently from the server's spend distribution buckets.
  const usageDepth = useMemo(() => {
    const buckets = adoption?.spendDistribution ?? [];
    let notActive = 0;
    let occasional = 0;
    let regular = 0;
    for (const b of buckets) {
      if (b.id === 'zero') notActive += b.userCount;
      else if (b.id === '1_10') occasional += b.userCount;
      else regular += b.userCount;
    }
    const total = notActive + occasional + regular;
    const pct = (n: number) => (total > 0 ? Number(((n / total) * 100).toFixed(1)) : 0);
    return {
      total,
      regular: { count: regular, pct: pct(regular) },
      occasional: { count: occasional, pct: pct(occasional) },
      notActive: { count: notActive, pct: pct(notActive) },
      buckets,
    };
  }, [adoption?.spendDistribution]);

  // The server populates equivalentSeatCostUsd & paygVsSeatsSavingsUsd ONLY when seatPriceConfirmed === true.
  const seatComparison =
    roi &&
    hasRequests &&
    activeCount > 0 &&
    roi.seatBenchmarkUsdPerUser > 0 &&
    typeof roi.equivalentSeatCostUsd === 'number' &&
    typeof roi.paygVsSeatsSavingsUsd === 'number'
      ? {
          seatPriceUsd: roi.seatBenchmarkUsdPerUser,
          equivalentSeatCostUsd: roi.equivalentSeatCostUsd,
          differenceUsd: roi.paygVsSeatsSavingsUsd,
          activePeople: activeCount,
        }
      : null;

  const hasOutcomes = Boolean(
    aiCoeOutcomes && aiCoeOutcomes.completedRequests + aiCoeOutcomes.erroredRequests > 0,
  );

  const childScopeLabel =
    data.childScopeType === 'bu'
      ? 'Business units'
      : data.childScopeType === 'team'
        ? 'Teams'
        : data.childScopeType === 'user'
          ? 'People'
          : 'Client surfaces';

  const pagination = data.childPagination ?? {
    page: 1,
    pageSize: childPageSize,
    total: data.byChildScope.length,
    totalPages: 1,
  };

  const canOpenSettings = canOpenPage('settings', access);

  return (
    <div className="space-y-8" data-testid="adoption-people-view">
      {/* Top Adoption & Active People Summary */}
      {!isUserScope ? (
        <section
          aria-label="Active people summary"
          className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4"
        >
          <div>
            <p className="text-small text-mid">Active in last 7 days</p>
            {windowsLoading && !active7d ? (
              <div className="mt-1.5 space-y-1.5">
                <Skeleton className="h-7 w-24" />
                <Skeleton className="h-4 w-36" />
              </div>
            ) : active7d && active7d.provisionedUsers > 0 ? (
              <>
                <p
                  data-testid="adoption-active-7d"
                  className="mt-0.5 font-mono-tabular text-title font-semibold text-ink"
                >
                  {active7d.activeUsers.toLocaleString('en-US')}{' '}
                  <span className="text-body font-normal text-muted">
                    of {active7d.provisionedUsers.toLocaleString('en-US')}
                  </span>
                </p>
                <p className="mt-0.5 text-small text-muted tabular-nums">
                  {formatPercent(active7d.adoptionRatePct)} of people with access
                </p>
              </>
            ) : (
              <>
                <p className="mt-0.5 text-title font-semibold text-mid">No data yet</p>
                <p className="mt-0.5 text-small text-muted">
                  Appears once people send requests
                </p>
              </>
            )}
          </div>

          <div>
            <p className="text-small text-mid">Active in last 28 days</p>
            {windowsLoading && !active28d ? (
              <div className="mt-1.5 space-y-1.5">
                <Skeleton className="h-7 w-24" />
                <Skeleton className="h-4 w-36" />
              </div>
            ) : active28d && active28d.provisionedUsers > 0 ? (
              <>
                <p
                  data-testid="adoption-active-28d"
                  className="mt-0.5 font-mono-tabular text-title font-semibold text-ink"
                >
                  {active28d.activeUsers.toLocaleString('en-US')}{' '}
                  <span className="text-body font-normal text-muted">
                    of {active28d.provisionedUsers.toLocaleString('en-US')}
                  </span>
                </p>
                <p className="mt-0.5 text-small text-muted tabular-nums">
                  {formatPercent(active28d.adoptionRatePct)} of people with access
                </p>
              </>
            ) : (
              <>
                <p className="mt-0.5 text-title font-semibold text-mid">No data yet</p>
                <p className="mt-0.5 text-small text-muted">
                  Appears once people send requests
                </p>
              </>
            )}
          </div>

          <Stat
            label="Cost per active person"
            value={
              hasRequests && activeCount > 0
                ? fmtTable(adoption?.avgSpendPerActiveUserUsd ?? summary.avgCostPerActiveUserUsd)
                : 'Not measured'
            }
            note={
              hasRequests && activeCount > 0 && adoption
                ? `Median ${fmtTable(adoption.medianSpendPerActiveUserUsd)} · ${periodLabel.toLowerCase()}`
                : 'Appears once people send requests'
            }
          />

          <Stat
            label="Cost per completed request"
            value={
              hasOutcomes && aiCoeOutcomes
                ? fmtUnit(aiCoeOutcomes.costPerCompletedRequestUsd)
                : 'Not measured'
            }
            note={
              hasOutcomes && aiCoeOutcomes
                ? `${aiCoeOutcomes.completedRequests.toLocaleString('en-US')} completed (${formatPercent(aiCoeOutcomes.successRatePct, 1)})`
                : 'Appears once requests complete'
            }
          />
        </section>
      ) : (
        <section
          aria-label="Person usage summary"
          className="grid grid-cols-1 gap-6 border-y border-line py-6 sm:grid-cols-3"
        >
          <Stat
            label={`Spend (${periodLabel.toLowerCase()})`}
            value={hasRequests ? fmtTable(summary.totalUsd) : 'Not used yet'}
            note={
              hasRequests
                ? `${summary.requestCount.toLocaleString('en-US')} requests · ${formatTokens(summary.totalTokens)} tokens`
                : 'No requests in this period'
            }
          />
          <Stat
            label="Cost per completed request"
            value={
              hasOutcomes && aiCoeOutcomes
                ? fmtUnit(aiCoeOutcomes.costPerCompletedRequestUsd)
                : 'Not measured'
            }
            note={
              hasOutcomes && aiCoeOutcomes
                ? `${aiCoeOutcomes.completedRequests.toLocaleString('en-US')} completed`
                : 'No completed requests yet'
            }
          />
          <Stat
            label="Cost of failed and blocked loops"
            value={
              hasOutcomes && aiCoeOutcomes
                ? fmtTable(aiCoeOutcomes.errorLoopWasteUsd)
                : 'Not measured'
            }
            note={
              hasOutcomes && aiCoeOutcomes
                ? `${aiCoeOutcomes.erroredRequests.toLocaleString('en-US')} failed or blocked requests`
                : 'No failed or blocked requests'
            }
            tone={
              hasOutcomes && aiCoeOutcomes && aiCoeOutcomes.errorLoopWasteUsd > 0
                ? 'watch'
                : 'plain'
            }
          />
        </section>
      )}

      {/* Usage depth breakdown & Quality / Loop waste (non-user scopes) */}
      {!isUserScope ? (
        <Section
          title="Usage depth"
          hint={`How people with access used AI coding tools during ${periodLabel.toLowerCase()}. Regular means ${fmtWhole(10)} or more spent in the period; occasional means under ${fmtWhole(10)}; not active yet means no requests.`}
          testId="adoption-depth-section"
        >
          {usageDepth.total === 0 ? (
            <EmptyNote
              title="No people with access yet"
              body="Once people are added to teams, their usage depth appears here."
            />
          ) : (
            <div className="space-y-6">
              {/* Single-hue blue stacked bar */}
              <div>
                <div className="flex h-3.5 w-full gap-1 overflow-hidden">
                  {usageDepth.regular.count > 0 ? (
                    <span
                      title={`Regular: ${usageDepth.regular.count.toLocaleString('en-US')} (${usageDepth.regular.pct}%)`}
                      style={{ flexGrow: usageDepth.regular.count }}
                      className="rounded-sm bg-blue-5"
                    />
                  ) : null}
                  {usageDepth.occasional.count > 0 ? (
                    <span
                      title={`Occasional: ${usageDepth.occasional.count.toLocaleString('en-US')} (${usageDepth.occasional.pct}%)`}
                      style={{ flexGrow: usageDepth.occasional.count }}
                      className="rounded-sm bg-blue-3"
                    />
                  ) : null}
                  {usageDepth.notActive.count > 0 ? (
                    <span
                      title={`Not active yet: ${usageDepth.notActive.count.toLocaleString('en-US')} (${usageDepth.notActive.pct}%)`}
                      style={{ flexGrow: usageDepth.notActive.count }}
                      className="rounded-sm bg-well"
                    />
                  ) : null}
                </div>

                <div className="mt-5 grid grid-cols-1 gap-6 sm:grid-cols-3">
                  <div>
                    <div className="flex items-center gap-2 text-small text-mid">
                      <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-blue-5" />
                      <span>Regular</span>
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                      {usageDepth.regular.count.toLocaleString('en-US')}{' '}
                      <span className="text-body font-normal text-muted">
                        ({formatPercent(usageDepth.regular.pct)})
                      </span>
                    </p>
                    <p className="mt-0.5 text-small text-muted">
                      Spent {fmtWhole(10)} or more in this period
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center gap-2 text-small text-mid">
                      <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-blue-3" />
                      <span>Occasional</span>
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                      {usageDepth.occasional.count.toLocaleString('en-US')}{' '}
                      <span className="text-body font-normal text-muted">
                        ({formatPercent(usageDepth.occasional.pct)})
                      </span>
                    </p>
                    <p className="mt-0.5 text-small text-muted">
                      Active, spent under {fmtWhole(10)} in this period
                    </p>
                  </div>

                  <div>
                    <div className="flex items-center gap-2 text-small text-mid">
                      <span
                        aria-hidden="true"
                        className="size-2.5 rounded-[2px] border border-line-strong bg-well"
                      />
                      <span>Not active yet</span>
                    </div>
                    <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">
                      {usageDepth.notActive.count.toLocaleString('en-US')}{' '}
                      <span className="text-body font-normal text-muted">
                        ({formatPercent(usageDepth.notActive.pct)})
                      </span>
                    </p>
                    <p className="mt-0.5 text-small text-muted">
                      Has access, no requests sent in this period
                    </p>
                  </div>
                </div>
              </div>

              {/* Outcome quality / failed & blocked loops strip */}
              <div className="grid grid-cols-1 gap-6 border-t border-line pt-5 sm:grid-cols-3">
                <Stat
                  label="Cost of failed and blocked loops"
                  value={
                    hasOutcomes && aiCoeOutcomes
                      ? fmtTable(aiCoeOutcomes.errorLoopWasteUsd)
                      : 'Not measured'
                  }
                  note={
                    hasOutcomes && aiCoeOutcomes
                      ? `${aiCoeOutcomes.erroredRequests.toLocaleString('en-US')} failed or blocked calls`
                      : 'Appears once requests are recorded'
                  }
                  tone={
                    hasOutcomes && aiCoeOutcomes && aiCoeOutcomes.errorLoopWasteUsd > 0
                      ? 'watch'
                      : 'plain'
                  }
                />
                <Stat
                  label="People with access"
                  value={provisionedCount.toLocaleString('en-US')}
                  note={`${activeCount.toLocaleString('en-US')} active during ${periodLabel.toLowerCase()}`}
                />
                <Stat
                  label="Average tokens per request"
                  value={hasRequests ? formatTokens(summary.avgTokensPerRequest) : 'Not measured'}
                  note={
                    hasRequests
                      ? `${summary.requestCount.toLocaleString('en-US')} requests total`
                      : 'Appears once requests are recorded'
                  }
                />
              </div>
            </div>
          )}
        </Section>
      ) : null}

      {/* Seat-price comparison — card ONLY when seatPriceConfirmed === true */}
      {!isUserScope ? (
        seatComparison ? (
          <section
            data-testid="seat-price-comparison-card"
            aria-label="Seat price comparison"
            className="rounded-xl border border-line bg-card p-5"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-4">
              <div>
                <h2 className="text-lead font-semibold text-ink">
                  Compared with per-seat pricing
                </h2>
                <p className="mt-1 max-w-[68ch] text-body text-mid">
                  At{' '}
                  <span className="font-mono-tabular font-medium text-ink">
                    {fmtTable(seatComparison.seatPriceUsd)}
                  </span>{' '}
                  per active person per month, seats for the{' '}
                  <span className="font-mono-tabular font-medium text-ink">
                    {seatComparison.activePeople.toLocaleString('en-US')}
                  </span>{' '}
                  active {seatComparison.activePeople === 1 ? 'person' : 'people'} in this period
                  would have cost{' '}
                  <span className="font-mono-tabular font-medium text-ink">
                    {fmtSummary(seatComparison.equivalentSeatCostUsd)}
                  </span>
                  . Actual spend was{' '}
                  <span
                    className={cn(
                      'font-mono-tabular font-semibold',
                      seatComparison.differenceUsd >= 0 ? 'text-positive' : 'text-status-alert',
                    )}
                  >
                    {fmtSummary(Math.abs(seatComparison.differenceUsd))}{' '}
                    {seatComparison.differenceUsd >= 0 ? 'less' : 'more'}
                  </span>
                  .
                </p>
              </div>
              {canOpenSettings ? (
                <Link to={{ page: 'settings' }} className={cn(linkClass, 'text-body shrink-0')}>
                  Change seat price
                </Link>
              ) : null}
            </div>
          </section>
        ) : (
          <p
            data-testid="seat-price-settings-hint"
            className="border-t border-line pt-4 text-small text-muted"
          >
            Want to compare usage cost against per-seat licences?{' '}
            {canOpenSettings ? (
              <Link to={{ page: 'settings' }} className={linkClass}>
                Enter a seat price in Settings
              </Link>
            ) : (
              'An administrator can enter your seat price in Settings.'
            )}
          </p>
        )
      ) : null}

      {/* Unit / Team / Person adoption breakdown table */}
      <Section
        title={`Adoption by ${childScopeLabel.toLowerCase()}`}
        hint={
          data.childScopeType === 'bu' || data.childScopeType === 'team'
            ? 'Select a name to drill down into its teams or people.'
            : undefined
        }
        action={
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2.5 size-3.5 text-muted"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label={`Search ${childScopeLabel.toLowerCase()}`}
                value={childSearch}
                onChange={(e) => onChildSearchChange(e.target.value)}
                placeholder={`Filter ${data.childScopeType === 'bu' ? 'units' : childScopeLabel.toLowerCase()}…`}
                className="h-10 sm:h-9 w-56 rounded-lg border border-line bg-card pr-2.5 pl-8 text-body text-ink focus:border-plot focus:outline-none"
              />
            </label>
            <select
              aria-label={`Sort ${childScopeLabel.toLowerCase()}`}
              value={childSort}
              onChange={(e) =>
                onChildSortChange(
                  e.target.value as 'spend_desc' | 'tokens_desc' | 'requests_desc' | 'name_asc',
                )
              }
              className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-body text-ink focus:border-plot focus:outline-none"
            >
              <option value="spend_desc">Highest spend</option>
              <option value="requests_desc">Most requests</option>
              <option value="tokens_desc">Most tokens</option>
              <option value="name_asc">Name (A–Z)</option>
            </select>
          </div>
        }
        className="border-t border-line pt-6"
        testId="adoption-breakdown-section"
      >
        {data.byChildScope.length === 0 ? (
          <EmptyNote
            title={`No ${childScopeLabel.toLowerCase()} found`}
            body={
              childSearch
                ? 'Try clearing the search filter.'
                : 'Breakdown rows appear once activity is recorded.'
            }
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th">
                      {data.childScopeType === 'bu'
                        ? 'Unit'
                        : data.childScopeType === 'team'
                          ? 'Team'
                          : data.childScopeType === 'user'
                            ? 'Person'
                            : 'Client'}
                    </th>
                    {data.childScopeType === 'bu' || data.childScopeType === 'team' ? (
                      <>
                        <th scope="col" className="ledger-th text-right">
                          Active / access
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Adoption
                        </th>
                        <th scope="col" className="ledger-th text-right">
                          Cost / active
                        </th>
                      </>
                    ) : null}
                    <th scope="col" className="ledger-th text-right">
                      Spend
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Requests
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.byChildScope.map((row) => {
                    const canDrill =
                      row.scopeType === 'bu' ||
                      row.scopeType === 'team' ||
                      row.scopeType === 'user';
                    const isEmailSub =
                      row.scopeType === 'user' && Boolean(row.subtitle?.includes('@'));
                    return (
                      <tr key={row.scopeId} className="transition-colors hover:bg-surface-hover">
                        <td className="px-3.5 py-3">
                          {canDrill ? (
                            <Link
                              to={{
                                page: 'adoption',
                                params: {
                                  scopeType: row.scopeType as ScopeType,
                                  scopeId: row.scopeId,
                                },
                              }}
                              className={cn(linkClass, 'font-medium')}
                            >
                              {row.scopeName}
                            </Link>
                          ) : (
                            <span className="font-medium text-ink">{row.scopeName}</span>
                          )}
                          {row.subtitle ? (
                            <div
                              title={isEmailSub ? row.subtitle : undefined}
                              className={cn(
                                'mt-0.5 text-small text-muted',
                                isEmailSub && 'max-w-[260px] truncate',
                              )}
                            >
                              {isEmailSub ? row.subtitle : sanitizePlainText(row.subtitle)}
                            </div>
                          ) : null}
                        </td>

                        {data.childScopeType === 'bu' || data.childScopeType === 'team' ? (
                          <>
                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                              {(row.activeUsersCount ?? 0).toLocaleString('en-US')} /{' '}
                              {(row.provisionedUsersCount ?? 0).toLocaleString('en-US')}
                            </td>
                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                              {(row.provisionedUsersCount ?? 0) > 0
                                ? formatPercent(row.adoptionRatePct ?? 0)
                                : 'No access'}
                            </td>
                            <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                              {(row.activeUsersCount ?? 0) > 0
                                ? fmtTable(row.avgSpendPerActiveUserUsd ?? 0)
                                : 'Not used yet'}
                            </td>
                          </>
                        ) : null}

                        <td
                          title={formatUsdSubtitle(row.totalUsd, 2) ?? undefined}
                          className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink"
                        >
                          {fmtTable(row.totalUsd)}
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                          {row.requestCount.toLocaleString('en-US')}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {pagination.total > childPageSize ? (
              <div className="border-t border-line px-4 py-3">
                <PaginationBar
                  page={childPage}
                  pageSize={childPageSize}
                  total={pagination.total}
                  totalPages={pagination.totalPages}
                  onPageChange={onChildPageChange}
                  onPageSizeChange={(next) => {
                    onChildPageSizeChange(next);
                    onChildPageChange(1);
                  }}
                  itemLabel={childScopeLabel.toLowerCase()}
                />
              </div>
            ) : null}
          </div>
        )}
      </Section>
    </div>
  );
}
