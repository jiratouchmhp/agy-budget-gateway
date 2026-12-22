import { useMemo } from 'react';
import { formatDisplayCurrency, type DisplayCurrency } from '@agy/shared';
import { Link } from '../../router';
import { canOpenPage, type AccessContext } from '../../routes';
import { linkClass } from '../ui/Page';
import type { HomeSummaryResponse } from './api';

export interface HomeBottomSummariesProps {
  access: AccessContext;
  home: HomeSummaryResponse;
  currency: DisplayCurrency;
  exchangeRateToUsd: number;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

function previousMonthComparisonLabel(
  billingMonth: string,
  billingCycleStartDay: number,
  isPastMonth: boolean,
): string {
  if (billingCycleStartDay > 1) {
    return isPastMonth ? 'vs previous billing cycle' : 'vs same days last cycle';
  }
  const m = /^(\d{4})-(\d{2})$/.exec(billingMonth);
  if (!m) return isPastMonth ? 'vs previous month' : 'vs same days last month';
  const prevIdx = (Number(m[2]) - 2 + 12) % 12;
  const prevName = MONTH_NAMES[prevIdx] ?? 'last month';
  return isPastMonth ? `vs ${prevName}` : `vs same days in ${prevName}`;
}

export function HomeBottomSummaries({
  access,
  home,
  currency,
  exchangeRateToUsd,
}: HomeBottomSummariesProps) {
  const showCosts = canOpenPage('costs', access);
  const showSavings = canOpenPage('savings', access);
  const showAdoption = canOpenPage('adoption', access);

  const visibleCount = Number(showCosts) + Number(showSavings) + Number(showAdoption);
  if (visibleCount === 0) return null;

  const fmtWhole = (usd: number) =>
    formatDisplayCurrency(usd, { currency, exchangeRateToUsd, summary: true });

  const fmtSigned = (usd: number) => {
    if (Math.abs(usd) < 0.005) return fmtWhole(0);
    const absStr = fmtWhole(Math.abs(usd));
    return usd > 0 ? `+${absStr}` : `-${absStr}`;
  };

  const maxDriverAbs = useMemo(
    () => Math.max(0.0001, ...home.changes.topDrivers.map((d) => Math.abs(d.deltaUsd))),
    [home.changes.topDrivers],
  );

  const gridColsClass =
    visibleCount === 3
      ? 'lg:grid-cols-3'
      : visibleCount === 2
        ? 'lg:grid-cols-2'
        : 'lg:grid-cols-1';

  const compareLabel = previousMonthComparisonLabel(
    home.billingMonth,
    home.billingCycleStartDay,
    home.isPastMonth,
  );

  const activeUsers = home.isPastMonth
    ? home.adoption.activeUsersMonthCount
    : home.adoption.activeUsers7dCount;
  const provisionedUsers = home.adoption.provisionedUsersCount;
  const hasActiveThisMonth = home.adoption.activeUsersMonthCount > 0;

  return (
    <div
      className={`grid grid-cols-1 gap-6 rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)] lg:gap-0 lg:divide-x lg:divide-line ${gridColsClass}`}
    >
      {/* Column 1: What changed this month */}
      {showCosts ? (
        <section aria-labelledby="home-changed-heading" className="min-w-0 lg:pr-6">
          <h2 id="home-changed-heading" className="text-body font-semibold text-ink">
            {home.isPastMonth ? 'What changed' : 'What changed this month'}
          </h2>

          <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono-tabular text-title font-semibold text-ink">
              {fmtSigned(home.changes.totalDeltaUsd)}
            </span>
            <span className="text-small text-mid">{compareLabel}</span>
          </p>

          {home.changes.topDrivers.length > 0 ? (
            <ul className="mt-3 space-y-2.5">
              {home.changes.topDrivers.map((driver) => {
                const barPct = Math.max(
                  6,
                  Math.round((Math.abs(driver.deltaUsd) / maxDriverAbs) * 100),
                );
                const isDecrease = driver.deltaUsd < 0;
                return (
                  <li key={driver.id} className="min-w-0">
                    <div className="flex items-baseline justify-between gap-3 text-body">
                      <span className="min-w-0 truncate text-mid" title={driver.label}>
                        {driver.label}
                      </span>
                      <span
                        className={`shrink-0 font-mono-tabular font-semibold ${
                          isDecrease ? 'text-positive' : 'text-ink'
                        }`}
                      >
                        {fmtSigned(driver.deltaUsd)}
                      </span>
                    </div>
                    <div
                      aria-hidden="true"
                      className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-well"
                    >
                      <div
                        className={`h-full rounded-full ${
                          isDecrease ? 'bg-positive-fill' : 'bg-plot'
                        }`}
                        style={{ width: `${barPct}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 text-small text-mid">
              No major changes across groups in this period.
            </p>
          )}

          <p className="mt-3.5">
            <Link to={{ page: 'costs' }} className={`${linkClass} text-body`}>
              See cost breakdown
            </Link>
          </p>
        </section>
      ) : null}

      {/* Column 2: Savings you can take */}
      {showSavings ? (
        <section
          aria-labelledby="home-savings-heading"
          className={`min-w-0 ${showCosts ? 'lg:px-6' : 'lg:pr-6'}`}
        >
          <h2 id="home-savings-heading" className="text-body font-semibold text-ink">
            Savings you can take
          </h2>

          {home.savings.items.length > 0 ? (
            <>
              <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
                <span className="font-mono-tabular text-title font-semibold text-ink">
                  {fmtWhole(home.savings.totalMonthlyUsd)}
                </span>
                <span className="text-small text-mid">a month</span>
              </p>

              <ul className="mt-3 space-y-2.5">
                {home.savings.items.map((item) => (
                  <li key={item.id} className="flex items-baseline justify-between gap-4 text-body">
                    <span className="min-w-0 text-mid">{item.label}</span>
                    <span className="shrink-0 font-mono-tabular font-semibold text-ink">
                      {fmtWhole(item.monthlyUsd)}
                    </span>
                  </li>
                ))}
              </ul>

              <p className="mt-3.5">
                <Link to={{ page: 'savings' }} className={`${linkClass} text-body`}>
                  Review opportunities
                </Link>
              </p>
            </>
          ) : (
            <>
              <p className="mt-2 text-body text-mid">
                No immediate savings found. Cache use and model mix are within target.
              </p>
              <p className="mt-3.5">
                <Link to={{ page: 'savings' }} className={`${linkClass} text-body`}>
                  Review opportunities
                </Link>
              </p>
            </>
          )}
        </section>
      ) : null}

      {/* Column 3: Adoption */}
      {showAdoption ? (
        <section
          aria-labelledby="home-adoption-heading"
          className={`min-w-0 ${showCosts || showSavings ? 'lg:pl-6' : ''}`}
        >
          <h2 id="home-adoption-heading" className="text-body font-semibold text-ink">
            Adoption
          </h2>

          <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono-tabular text-title font-semibold text-ink">
              {activeUsers.toLocaleString('en-US')}
            </span>
            <span className="text-small text-mid">
              of {provisionedUsers.toLocaleString('en-US')}{' '}
              {home.isPastMonth ? 'people active' : 'active in the last 7 days'}
            </span>
          </p>

          <dl className="mt-3 space-y-2">
            <div className="flex items-baseline justify-between gap-4 text-body">
              <dt className="text-mid">Cost per active person</dt>
              <dd className="font-mono-tabular font-semibold text-ink">
                {hasActiveThisMonth
                  ? formatDisplayCurrency(home.adoption.avgSpendPerActiveUserUsd, {
                      currency,
                      exchangeRateToUsd,
                    })
                  : 'No active users'}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 text-body">
              <dt className="text-mid">Spend from the top 10% of users</dt>
              <dd className="font-mono-tabular font-semibold text-ink">
                {hasActiveThisMonth
                  ? `${Math.round(home.adoption.top10PctSpendShare)}%`
                  : 'Not measured yet'}
              </dd>
            </div>
          </dl>

          <p className="mt-3.5">
            <Link to={{ page: 'adoption' }} className={`${linkClass} text-body`}>
              See adoption and value
            </Link>
          </p>
        </section>
      ) : null}
    </div>
  );
}
