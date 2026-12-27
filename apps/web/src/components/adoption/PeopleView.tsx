import { useEffect, useState } from 'react';
import {
  describeActiveDays,
  describeConcentration,
  describeSpread,
  normalWeekday,
  weekendIndexes,
  type CohortRetentionResponse,
  type FinOpsEfficiencyResponse,
  type SeriesResponse,
} from '@agy/shared';
import { ArrowRight, ChartNoAxesColumn, Target, Users } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link, useRoute } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { formatShortDate, pluralize } from '../../utils/format';
import { getTodayDateKeyInTz } from '../finops/finopsFormat';
import { Figure, KeyList, Loaded } from '../finops/parts';
import type { Request } from '../finops/useRequest';
import { BarList, Legend, SplitBar } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { Skeleton } from '../ui/Page';
import { usePeriod } from '../ui/ScopeBar';
import { ColumnChart, RingsChart, formatCount, formatMoney, formatPercentWhole } from '../viz';
import type { ActiveWindow } from './activeWindow';
import { CohortRetentionCard } from './CohortRetentionCard';
import { DepthCard, type DepthFilter } from './DepthCard';
import { ScopeTableCard, type ScopeTableState } from './ScopeTableCard';
import { SeatPriceCard } from './SeatPriceCard';

type Usage = ExtendedTokenUsageAnalyticsResponse;

const num = (n: number) => n.toLocaleString('en-US');

function SpreadCard({
  data,
  efficiency,
  last7,
  last28,
}: {
  data: Usage;
  efficiency: Request<FinOpsEfficiencyResponse>;
  last7: Request<ActiveWindow | null>;
  last28: Request<ActiveWindow | null>;
}) {
  const period = usePeriod();
  const people = data.adoption?.provisionedUsersCount ?? 0;
  const active = data.adoption?.activeUsersCount ?? data.summary.activeUsersCount;
  const today = getTodayDateKeyInTz(data.timezone);
  const weekday = normalWeekday((efficiency.data?.unitEconomicsDaily ?? []).filter((d) => d.date !== today));
  const share = (n: number) => (people > 0 ? (100 * n) / people : 0);
  const isWeek = period.range === '7d' && !period.month;
  const rings = [
    { id: isWeek ? '7d' : 'period', label: period.label, value: share(active), text: `${num(active)} of ${num(people)}`, color: 'var(--viz-1)' },
    ...(last7.data && !isWeek ? [{ id: '7d', label: 'Last 7 days', value: last7.data.pct, text: num(last7.data.activeUsers), color: 'var(--viz-2)' }] : []),
    ...(weekday === null ? [] : [{ id: 'weekday', label: 'Typical weekday', value: share(weekday), text: `~${num(weekday)}`, color: 'var(--viz-3)' }]),
  ];
  const lastDay = data.dailySeries?.[data.dailySeries.length - 1]?.date;
  const isPastPeriod = lastDay ? lastDay < today : Boolean(period.month);
  const waiting = (!isPastPeriod && last7.loading && !last7.data) || (efficiency.loading && !efficiency.data);
  const periodFinding =
    people > 0 && active > 0
      ? `**${Math.round((100 * active) / people)}%** active in ${period.label}.`
      : null;
  return (
    <Card
      span={4}
      icon={Users}
      title="Active adoption"
      finding={last7.data ? describeSpread(last7.data.activeUsers, last7.data.people) : isPastPeriod ? periodFinding : null}
      info="Share of provisioned users who sent at least one request."
    >
      {people === 0 ? (
        <EmptyArt size="sm" title="No provisioned users yet" detail="Add users to a team to track active adoption." />
      ) : waiting ? (
        <Skeleton className="h-[326px] w-full" />
      ) : (
        <>
          <RingsChart
            label="Active users as a share of provisioned users"
            height={176}
            rings={rings.map((r) => ({ ...r, display: `${r.text}, ${formatPercentWhole(r.value)}` }))}
            table={{
              columns: [
                { label: 'Window' },
                { label: 'Active users', align: 'right' },
                { label: 'Share', align: 'right' },
              ],
              rows: [
                ...rings.map((r) => [r.label, r.text, formatPercentWhole(r.value)]),
                ...(last28.data ? [['Last 28 days', num(last28.data.activeUsers), formatPercentWhole(last28.data.pct)]] : []),
              ],
            }}
          />
          <KeyList
            className="mt-3"
            rows={[
              ...rings.map((r) => ({
                id: r.id,
                color: r.color,
                label: r.label,
                value: r.id === '7d' ? <span data-testid="adoption-active-7d">{r.text}</span> : r.text,
              })),
              ...(last28.data
                ? [{ id: '28d', label: 'Last 28 days', value: <span data-testid="adoption-active-28d">{num(last28.data.activeUsers)}</span> }]
                : []),
            ]}
          />
        </>
      )}
    </Card>
  );
}

function ActiveDaysCard({ efficiency }: { efficiency: Request<FinOpsEfficiencyResponse> }) {
  const [view, setView] = useState<'people' | 'cost'>('people');
  const daily = efficiency.data?.unitEconomicsDaily ?? [];
  const today = getTodayDateKeyInTz(efficiency.data?.timezone);
  const cost = view === 'cost';
  const personDays = daily.reduce((n, d) => n + d.activeUsers, 0);
  const average = personDays > 0 ? daily.reduce((n, d) => n + d.totalUsd, 0) / personDays : 0;
  return (
    <Card
      span={8}
      wide
      icon={ChartNoAxesColumn}
      title={cost ? 'Daily cost per active user' : 'Daily active users'}
      finding={cost ? (average > 0 ? `**${formatMoney(average)}** average daily spend per active user.` : null) : describeActiveDays(daily.filter((d) => d.date !== today))}
      info="Weekends are shaded lighter. Today’s data is still in progress."
      action={
        <Segmented
          label="Chart"
          value={view}
          onChange={setView}
          options={[
            { id: 'people', label: 'Active users' },
            { id: 'cost', label: 'Cost per user' },
          ]}
        />
      }
    >
      <Loaded request={efficiency} what="Active users" height={330}>
        {({ unitEconomicsDaily: days }) =>
          personDays === 0 ? (
            <EmptyArt size="sm" title="No active users yet" detail="Daily activity appears once a request is recorded." />
          ) : (
            <ColumnChart
              key={view}
              label={cost ? 'Daily cost per active user' : 'Daily active users'}
              height={286}
              x={days.map((d) => formatShortDate(d.date))}
              series={[
                cost
                  ? { id: 'cost', label: 'Cost per user', values: days.map((d) => d.usdPerActiveDev), color: 'var(--viz-1)' }
                  : { id: 'people', label: 'Active users', values: days.map((d) => d.activeUsers), color: 'var(--viz-1)' },
              ]}
              format={cost ? undefined : formatCount}
              mutedIndexes={weekendIndexes(days.map((d) => d.date))}
              table={{
                columns: ['Day', 'Active users', 'Cost per user', 'Spend'],
                rows: days.map((d) => [formatShortDate(d.date), d.activeUsers, formatMoney(d.usdPerActiveDev), formatMoney(d.totalUsd)]),
              }}
            />
          )
        }
      </Loaded>
    </Card>
  );
}

function ConcentrationCard({ data, efficiency, spread, span }: { span: 5 | 6; data: Usage; efficiency: Request<FinOpsEfficiencyResponse>; spread: Request<SeriesResponse> }) {
  const { access } = useSession();
  const c = efficiency.data?.concentration;
  const top = c?.top10PctUserCount ?? 0;
  const pair = (peoplePart: number, rest: number, show: (v: number) => string) => [
    { id: 'top', label: 'Top 10%', value: peoplePart, color: 'var(--viz-1)', display: show(peoplePart) },
    { id: 'rest', label: 'Remaining 90%', value: rest, color: 'var(--heat-1)', display: show(rest) },
  ];
  return (
    <Card
      span={span}
      icon={Target}
      title="Spend concentration"
      finding={c ? describeConcentration(c.activeUsersCount, c.top10PctSpendShare) : null}
      action={
        canOpenPage('costs', access) ? (
          <Link to={{ page: 'costs', view: 'people' }} className="ledger-btn-secondary ledger-btn-sm">
            View users
          </Link>
        ) : undefined
      }
    >
      <Loaded request={efficiency} what="Spend concentration" height={236}>
        {() =>
          !c || c.activeUsersCount === 0 ? (
            <EmptyArt size="sm" title="No spend yet" detail="Shows how spend is distributed across active users." />
          ) : (
            <>
              {c.activeUsersCount >= 10 ? (
                <>
                  <p className="mb-1.5 text-small text-mid">Users</p>
                  <SplitBar height={34} label="Users" parts={pair(top, c.activeUsersCount - top, (v) => pluralize(v, 'user'))} />
                  <p className="mt-3 mb-1.5 text-small text-mid">Spend</p>
                  {(() => {
                    const topShare = Math.min(100, Math.max(0, Math.round(c.top10PctSpendShare)));
                    const restShare = Math.max(0, 100 - topShare);
                    return <SplitBar height={34} label="Spend" parts={pair(topShare, restShare, formatPercentWhole)} />;
                  })()}
                  <Legend
                    className="mt-3"
                    items={[
                      { label: `Top 10% (${num(top)})`, color: 'var(--viz-1)' },
                      { label: 'Remaining 90%', color: 'var(--heat-1)' },
                    ]}
                  />
                </>
              ) : (
                <Loaded request={spread} what="Spend per user" height={90}>
                  {({ peopleSpread }) => (
                    <BarList
                      label="Users by spend"
                      items={(peopleSpread?.top ?? []).slice(0, 4).map((t) => ({
                        id: t.userId,
                        label: t.displayName,
                        value: t.spendUsd,
                        display: formatMoney(t.spendUsd),
                        icon: <Face name={t.displayName} size={24} />,
                      }))}
                    />
                  )}
                </Loaded>
              )}
              <div className="mt-auto grid grid-cols-2 gap-2.5 pt-4">
                <Figure label="Average per user" value={formatMoney(data.adoption?.avgSpendPerActiveUserUsd ?? data.summary.avgCostPerActiveUserUsd)} />
                <Figure label="Median per user" value={formatMoney(data.adoption?.medianSpendPerActiveUserUsd ?? c.medianUserSpendUsd)} />
              </div>
            </>
          )
        }
      </Loaded>
    </Card>
  );
}

/** Engagement, cohort retention, usage depth, and pay-as-you-go ROI. */
export function PeopleView({
  data,
  efficiency,
  last7,
  last28,
  spread,
  cohorts,
  cohortGranularity = 'week',
  onCohortGranularity,
  seatPriceUsd,
  onSeatPriceChange,
  table,
}: {
  data: Usage;
  efficiency: Request<FinOpsEfficiencyResponse>;
  last7: Request<ActiveWindow | null>;
  last28: Request<ActiveWindow | null>;
  /** Only asked for when a few people are active, who are then shown by name. */
  spread: Request<SeriesResponse>;
  cohorts?: Request<CohortRetentionResponse>;
  cohortGranularity?: 'week' | 'month';
  onCohortGranularity?: (next: 'week' | 'month') => void;
  seatPriceUsd?: number | null;
  onSeatPriceChange?: (next: number | null) => void;
  table: ScopeTableState;
}) {
  const { route } = useRoute();
  const { access, tree } = useSession();
  const [depthFilter, setDepthFilter] = useState<DepthFilter | null>(null);

  // Clear depth filter when switching scope so stale spend-band filters never hide a new scope.
  useEffect(() => {
    setDepthFilter(null);
  }, [data.scope.scopeType, data.scope.scopeId]);

  // A few units fit beside a chart. A longer list gets its own row at the end. Decided by the size of the
  // organization and not by the rows on screen, so the page stays still while someone searches.
  const units = (tree?.organizations ?? []).flatMap((o) => o.businessUnits);
  const children = data.scope.scopeType === 'org' ? units.length : (units.find((u) => u.buId === data.scope.scopeId)?.teams.length ?? 0);
  const long = data.childScopeType === 'user' || children > 5;
  if (data.scope.scopeType === 'user') {
    const periodParams = {
      month: route.params.month,
      range: route.params.range,
      from: route.params.from,
      to: route.params.to,
    };
    const userCostsRoute = {
      page: 'costs' as const,
      view: 'overview',
      params: {
        ...periodParams,
        scopeType: 'user',
        scopeId: data.scope.scopeId,
      },
    };
    const orgAdoptionRoute = {
      page: 'adoption' as const,
      view: 'people',
      params: periodParams,
    };
    return (
      <div data-testid="adoption-people-view">
        <Grid>
          <Card
            span={12}
            icon={Users}
            title={`Individual activity for ${data.scope.scopeName}`}
            finding="Engagement and ROI metrics compare adoption across teams and business units."
            testId="adoption-user-scope-callout"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="max-w-[64ch] text-small text-mid">
                View this user&apos;s daily spend, model breakdown, sessions, and request outcomes in Costs, or switch back to organization-level adoption metrics.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {canOpenPage('costs', access) ? (
                  <Link to={userCostsRoute} className="ledger-btn-primary">
                    Open user costs
                    <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                ) : null}
                <Link to={orgAdoptionRoute} className="ledger-btn-secondary">
                  View organization adoption
                </Link>
              </div>
            </div>
          </Card>
          {(data.byChildScope ?? []).length > 0 ? (
            <ScopeTableCard data={data} table={table} span={12} />
          ) : null}
        </Grid>
      </div>
    );
  }
  return (
    <div data-testid="adoption-people-view">
      {/* At medium width the half cards move up into the gaps next to each other. */}
      <Grid className="[&>.card-grid]:[grid-auto-flow:dense]">
        <SpreadCard data={data} efficiency={efficiency} last7={last7} last28={last28} />
        <ActiveDaysCard efficiency={efficiency} />
        {cohorts && onCohortGranularity ? (
          <CohortRetentionCard
            request={cohorts}
            granularity={cohortGranularity}
            onGranularity={onCohortGranularity}
          />
        ) : null}
        {long ? (
          <>
            <ConcentrationCard data={data} efficiency={efficiency} spread={spread} span={6} />
            <DepthCard
              data={data}
              span={6}
              depthFilter={depthFilter}
              onSelectFilter={setDepthFilter}
            />
            <SeatPriceCard
              data={data}
              cohorts={cohorts}
              seatPriceUsd={seatPriceUsd}
              onSeatPriceChange={onSeatPriceChange}
            />
            <ScopeTableCard
              data={data}
              table={table}
              span={12}
              depthFilter={depthFilter}
              onClearDepthFilter={() => setDepthFilter(null)}
            />
          </>
        ) : (
          <>
            <ConcentrationCard data={data} efficiency={efficiency} spread={spread} span={5} />
            <ScopeTableCard
              data={data}
              table={table}
              span={7}
              depthFilter={depthFilter}
              onClearDepthFilter={() => setDepthFilter(null)}
            />
            <DepthCard
              data={data}
              span={12}
              depthFilter={depthFilter}
              onSelectFilter={setDepthFilter}
            />
            <SeatPriceCard
              data={data}
              cohorts={cohorts}
              seatPriceUsd={seatPriceUsd}
              onSeatPriceChange={onSeatPriceChange}
            />
          </>
        )}
      </Grid>
    </div>
  );
}
