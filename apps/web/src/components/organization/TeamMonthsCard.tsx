import { useMemo, useState } from 'react';
import type { ScopeType } from '@agy/shared';
import { TrendingUp } from 'lucide-react';
import { getTeamMonths, type TeamMonthsResponse } from '../../api/deepDive';
import { Loaded } from '../finops/parts';
import { useRequest } from '../finops/useRequest';
import { BarList } from '../ui/Bars';
import { Card } from '../ui/Card';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { SeriesPathChart, formatCount, formatMoney, type PathSeries } from '../viz';
import { lineColor, shownOf } from '../viz/pathLines';

type Level = 'bu' | 'team';
type Measure = 'spend' | 'people';

const monthName = (key: string, style: 'short' | 'long' = 'short') =>
  new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', { month: style, timeZone: 'UTC' });

interface MonthTeam {
  id: string;
  name: string;
  months: Array<{ month: string; people: number; perPerson: number; totalUsd: number }>;
}

/** Finished months only, because half a month always looks cheap. The current month stands in until one is finished. */
export function monthTeams(data: TeamMonthsResponse): { teams: MonthTeam[]; running: boolean } {
  const current = data.months[data.months.length - 1];
  const finished = data.items.some((t) => t.months.some((m) => m.month !== current));
  const teams = data.items
    .map((t) => ({
      id: t.scopeId,
      name: t.scopeName,
      months: t.months
        .filter((m) => m.activeUsers > 0 && (m.month !== current) === finished)
        .map((m) => ({
          month: m.month,
          people: m.activeUsers,
          perPerson: m.totalUsd / m.activeUsers,
          totalUsd: m.totalUsd,
        })),
    }))
    .filter((t) => t.months.length > 0);
  return { teams, running: !finished };
}

export function describeTeamMonths(teams: readonly MonthTeam[], running: boolean): string | null {
  const [moved] = teams.filter((t) => t.months.length > 1);
  if (moved) {
    const a = moved.months[0];
    const b = moved.months[moved.months.length - 1];
    const people = a.people === b.people ? `stayed at **${formatCount(b.people)}** active` : `went from **${formatCount(a.people)}** to **${formatCount(b.people)}** active`;
    return `**${moved.name}** ${people} ${b.people === 1 ? 'user' : 'users'} between ${monthName(a.month)} and ${monthName(b.month)}. Spend per user went from **${formatMoney(a.perPerson)}** to **${formatMoney(b.perPerson)}**.`;
  }
  if (teams.length === 0) return null;
  const last = (t: MonthTeam) => t.months[t.months.length - 1];
  const top = teams.reduce((a, b) => (last(b).perPerson > last(a).perPerson ? b : a));
  return `**${top.name}** spends the most per user: **${formatMoney(last(top).perPerson)}** ${running ? 'so far this month' : `in ${monthName(last(top).month, 'long')}`}, with **${formatCount(last(top).people)}** active.`;
}

/** Months along the bottom, in calendar order. */
export function teamMonthPaths(teams: readonly MonthTeam[], measure: Measure = 'spend', months: readonly string[] = monthsOf(teams)): PathSeries[] {
  return teams.map((t, i) => ({
    id: t.id,
    label: t.name,
    color: lineColor(i),
    points: t.months.map((m, k) => ({
      id: m.month,
      label: monthName(m.month),
      x: months.indexOf(m.month),
      y: measure === 'spend' ? m.perPerson : m.people,
      ring: t.months.length > 1 && k === t.months.length - 1,
      detail: [
        { label: 'Total spend', value: formatMoney(m.totalUsd) },
        measure === 'spend'
          ? { label: 'Active users', value: formatCount(m.people) }
          : { label: 'Spend per user', value: formatMoney(m.perPerson) },
      ],
    })),
  }));
}

const monthsOf = (teams: readonly MonthTeam[]) => [...new Set(teams.flatMap((t) => t.months.map((m) => m.month)))].sort();

/** Is a team growing because more people use it, or because each person uses more? */
export function TeamMonthsCard({
  scopeType,
  scopeId,
  initialData,
}: {
  /** Empty for the whole organization. */
  scopeType?: ScopeType;
  scopeId?: string;
  initialData?: TeamMonthsResponse;
}) {
  const wide = !scopeType || scopeType === 'org';
  const [level, setLevel] = useState<Level>('team');
  const live = useRequest(initialData ? null : `${scopeType ?? ''}|${scopeId ?? ''}|${level}`, (signal) =>
    getTeamMonths({ scopeType, scopeId, level }, { signal }),
  );
  const request = initialData ? { ...live, data: initialData } : live;
  const { teams, running } = useMemo(
    () => (request.data ? monthTeams(request.data) : { teams: [], running: false }),
    [request.data],
  );
  const [measure, setMeasure] = useState<Measure>('spend');
  const months = useMemo(() => monthsOf(teams), [teams]);
  const series = useMemo(() => teamMonthPaths(teams, measure, months), [teams, measure, months]);
  const cut = shownOf(request.data?.items.length ?? 0, request.data?.total ?? 0, level === 'bu' ? 'business units' : 'teams');
  return (
    <Card
      span={12}
      wide
      icon={TrendingUp}
      title="Users and spend per user"
      finding={request.data ? describeTeamMonths(teams, running) : null}
      info={`One line per ${level === 'bu' ? 'business unit' : 'team'}, one dot per month, and a ring on the latest. Compare both measures to see if spend grew because more people joined or because each person used more.${running ? '' : ' The current month is left out until it ends.'}${cut ? ` ${cut}` : ''}`}
      testId="team-months-card"
      action={
        wide ? (
          <Segmented
            label="Group by"
            testId="team-months-level"
            value={level}
            onChange={setLevel}
            options={[
              { id: 'team', label: 'Teams' },
              { id: 'bu', label: 'Business units' },
            ]}
          />
        ) : undefined
      }
    >
      <Loaded request={request} what="Users and spend per user" height={360}>
        {() =>
          series.length === 0 ? (
            <EmptyArt size="sm" title="No team usage yet" detail="Teams appear here once their people send requests." />
          ) : !teams.some((t) => t.months.length > 1) ? (
            // One month has no direction yet, and small teams would all sit in one column.
            <>
              <p className="mb-3 text-small text-muted">
                Spend per active user{running ? ', this month so far' : ''}. Lines appear after two finished months.
              </p>
              <BarList
                label="Spend per active user"
                items={[...teams]
                  .map((t, i) => ({ t, m: t.months[0], color: lineColor(i) }))
                  .sort((a, b) => b.m.perPerson - a.m.perPerson)
                  .map(({ t, m, color }) => ({
                    id: t.id,
                    label: t.name,
                    value: m.perPerson,
                    display: formatMoney(m.perPerson),
                    right: `${formatCount(m.people)} active`,
                    color,
                  }))}
              />
              {cut ? <p className="mt-2 text-small text-muted">{cut}</p> : null}
            </>
          ) : (
            <>
              <SeriesPathChart
                label={`${measure === 'spend' ? 'Spend per active user' : 'Active users'}, by month`}
                testId="team-months-chart"
                height={360}
                series={series}
                dots="ends"
                dotLabels={false}
                xLabel="Month"
                xFormat={(v) => (months[Math.round(v)] ? monthName(months[Math.round(v)]) : '')}
                xRange={[0, Math.max(1, months.length - 1)]}
                xTicks={months.map((_, i) => i)}
                yLabel={measure === 'spend' ? 'Spend per active user' : 'Active users'}
                yKind="value"
                yFormat={measure === 'spend' ? formatMoney : formatCount}
                header={
                  <Segmented
                    label="Show"
                    testId="team-months-measure"
                    value={measure}
                    onChange={setMeasure}
                    options={[
                      { id: 'spend', label: 'Spend per user' },
                      { id: 'people', label: 'Active users' },
                    ]}
                  />
                }
                seriesHead={level === 'bu' ? 'Business unit' : 'Team'}
                pointHead="Month"
              />
              {cut ? <p className="mt-2 text-small text-muted">{cut}</p> : null}
            </>
          )
        }
      </Loaded>
    </Card>
  );
}
