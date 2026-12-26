import { useEffect, useState } from 'react';
import {
  describeActiveDays,
  describeConcentration,
  describeAdoptionOutcomes,
  describeSpread,
  normalWeekday,
  weekendIndexes,
  type CohortRetentionResponse,
  type FinOpsEfficiencyResponse,
  type SeriesResponse,
} from '@agy/shared';
import { ChartNoAxesColumn, CircleCheck, DollarSign, Target, Users } from 'lucide-react';
import type { ExtendedTokenUsageAnalyticsResponse } from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { formatShortDate, formatTokens, pluralize } from '../../utils/format';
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
import { ColumnChart, DonutChart, RingsChart, formatCount, formatMoney, formatPercentWhole } from '../viz';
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

function OutcomeCard({ data, span, wide }: { data: Usage; span: 5 | 6; wide?: boolean }) {
  const o = data.aiCoeOutcomes;
  const ended = o ? o.completedRequests + o.erroredRequests : 0;
  return (
    <Card
      span={span}
      wide={wide}
      icon={CircleCheck}
      tone="good"
      title="Outcomes"
      finding={o ? describeAdoptionOutcomes(o.completedRequests, o.erroredRequests) : null}
      info="Completed requests returned a model response. Unsuccessful requests failed or were blocked by a budget cap or guardrail."
    >
      {!o || ended === 0 ? (
        <EmptyArt size="sm" title="No requests in this period" detail="Shows request completion rate and average cost per completed request." />
      ) : (
        <div className="flex flex-1 flex-wrap items-center gap-x-6 gap-y-4">
          <div className="w-[150px] shrink-0 max-sm:mx-auto">
            <DonutChart
              label="Request outcomes"
              height={150}
              format={formatCount}
              parts={[
                { id: 'done', label: 'Completed', value: o.completedRequests, color: 'var(--good-fill)' },
                { id: 'ended', label: 'Blocked or failed', value: o.erroredRequests, color: 'var(--hot-fill)' },
              ]}
              centre={
                <>
                  <span className="text-title font-semibold">{formatPercentWhole((100 * o.completedRequests) / ended)}</span>
                  <span className="text-caption text-muted">completed</span>
                </>
              }
            />
          </div>
          <KeyList
            className="min-w-[200px] flex-1"
            rows={[
              { id: 'done', color: 'var(--good-fill)', label: 'Completed', note: `${formatMoney(o.costPerCompletedRequestUsd)} per request`, value: num(o.completedRequests) },
              {
                id: 'ended',
                color: 'var(--hot-fill)',
                label: 'Blocked or failed',
                note: o.errorLoopWasteUsd > 0 ? `${formatMoney(o.errorLoopWasteUsd)} retry waste` : formatMoney(0),
                value: num(o.erroredRequests),
              },
              { id: 'tokens', label: 'Tokens per request', value: formatTokens(data.summary.avgTokensPerRequest) },
            ]}
          />
        </div>
      )}
    </Card>
  );
}

/** One person: their spend by day instead of how use has spread. */
function PersonSpendCard({ data }: { data: Usage }) {
  const { summary, dailySeries } = data;
  return (
    <Card
      span={7}
      wide
      icon={DollarSign}
      title="Spend by day"
      finding={summary.requestCount > 0 ? `**${formatMoney(summary.totalUsd)}** across ${pluralize(summary.requestCount, 'request')} and ${formatTokens(summary.totalTokens)} tokens.` : null}
    >
      {summary.requestCount === 0 ? (
        <EmptyArt title="No activity in this period" detail="Select another period or check back later." />
      ) : (
        <ColumnChart
          label="Spend by day"
          height={230}
          x={dailySeries.map((d) => formatShortDate(d.date))}
          series={[{ id: 'spend', label: 'Spend', values: dailySeries.map((d) => d.totalUsd), color: 'var(--viz-1)' }]}
          mutedIndexes={weekendIndexes(dailySeries.map((d) => d.date))}
          table={{ columns: ['Day', 'Spend', 'Requests'], rows: dailySeries.map((d) => [formatShortDate(d.date), formatMoney(d.totalUsd), d.requestCount]) }}
        />
      )}
    </Card>
  );
}

/** Who uses it, how much, and what comes out of it. */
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
  const { tree } = useSession();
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
    return (
      <div data-testid="adoption-people-view">
        <Grid>
          <PersonSpendCard data={data} />
          <OutcomeCard data={data} span={5} />
          <ScopeTableCard data={data} table={table} span={12} />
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
            <OutcomeCard data={data} span={6} wide />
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
              span={6}
              depthFilter={depthFilter}
              onSelectFilter={setDepthFilter}
            />
            <OutcomeCard data={data} span={6} />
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
