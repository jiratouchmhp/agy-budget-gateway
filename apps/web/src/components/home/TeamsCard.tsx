import { useMemo } from 'react';
import { Layers } from 'lucide-react';
import { describeCapsRunningOut, describeLargestShare, type BudgetStatus, type HomeSummaryResponse, type PaginatedUsersResponse, type SeriesResponse } from '@agy/shared';
import { useSession } from '../../session';
import { Card } from '../ui/Card';
import { Legend } from '../ui/Bars';
import { NEUTRAL_COLOR, colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { LoadError, Skeleton } from '../ui/Page';
import { TileMap, TrendChart, formatCount, formatMoney, type Tile, type TileGroup, type VizTable } from '../viz';
import type { Loaded } from '../ui/useLoad';
import { placeColor, shortDay } from './days';
import { FEW_DAYS } from './SpendCard';

/** More tiles than this are too small to read. The rest goes into one. */
const MOST_TILES = 18;
const HEIGHT = 286;

interface Row {
  id: string;
  name: string;
  usd: number;
  capUsd: number | null;
  dailyLimitUsd?: number | null;
  status?: BudgetStatus;
  stopsOn: string | null;
  unitId: string;
}

const usedPct = (r: Pick<Row, 'usd' | 'capUsd'>) => (r.capUsd ? (100 * r.usd) / r.capUsd : null);

function rowsOf(home: HomeSummaryResponse, series: SeriesResponse | null, people: PaginatedUsersResponse | null): Row[] {
  if (home.scope.scopeType !== 'team') {
    return (series?.spendByChild ?? [])
      .filter((c) => c.scopeType === 'team')
      .map((c) => ({
        id: c.scopeId,
        name: c.scopeName,
        usd: c.totalUsd,
        capUsd: c.capUsd,
        stopsOn: c.stopsOn,
        unitId: c.parentId ?? c.scopeId,
      }));
  }
  if (people) {
    return people.items.map((p) => ({
      id: p.userId,
      name: p.displayName,
      usd: p.monthlySpendUsd,
      capUsd: p.monthlyUncapped || p.policy.monthlyUncapped ? null : p.effectiveLimitUsd,
      dailyLimitUsd: p.dailyLimitUsd ?? p.policy.dailyUsdLimit ?? null,
      status: p.effectiveStatus ?? p.status,
      stopsOn: null,
      unitId: home.scope.scopeId,
    }));
  }
  // Caps of a finished month are not kept, so a past month shows spend only.
  return (series?.vendorsByChild ?? []).map((p) => ({
    id: p.scopeId,
    name: p.scopeName,
    usd: p.totalUsd,
    capUsd: null,
    stopsOn: null,
    unitId: home.scope.scopeId,
  }));
}

/** Where the money goes: a tile for each team, or for each person when this is one team. */
export function TeamsCard({
  home,
  series,
  people,
  span = 7,
}: {
  home: HomeSummaryResponse;
  series: Loaded<SeriesResponse>;
  /** Only for a team in the current month. */
  people: Loaded<PaginatedUsersResponse> | null;
  span?: 7 | 12;
}) {
  const { tree } = useSession();
  const colorVersion = useColorVersion();
  const isTeam = home.scope.scopeType === 'team';
  const source = people ?? series;
  const total = home.spend.totalUsd;

  const { groups, rows, table, bars, rest } = useMemo(() => {
    const rows = rowsOf(home, series.data, people?.data ?? null).sort((a, b) => b.usd - a.usd);
    const units = new Map((tree?.organizations ?? []).flatMap((o) => o.businessUnits).map((u) => [u.buId, u.name]));
    const past = home.isPastMonth;
    const tile = (r: Row): Tile => {
      const used = usedPct(r);
      const blockedByDaily = isTeam && !past && r.status === 'blocked';
      const full = (!past && used !== null && used >= 100) || blockedByDaily;
      return {
        id: r.id,
        label: r.name,
        value: r.usd,
        capPct: isTeam && r.capUsd === null ? null : used,
        note: blockedByDaily
          ? 'Daily cap reached'
          : full
            ? 'Limit reached'
            : r.stopsOn && !past
              ? `Exhausts ${shortDay(r.stopsOn)}`
              : undefined,
        alert: full || (Boolean(r.stopsOn) && !past),
        to: isTeam
          ? { page: 'costs', params: { scopeType: 'user', scopeId: r.id } }
          : { page: 'home', params: { scopeType: 'team', scopeId: r.id } },
      };
    };

    // Most people in a team spend a little. Only those with a visible share get a tile, and with few of them bars.
    const visible = rows.filter((r) => r.usd >= total * 0.04);
    const bars = isTeam ? visible.length < 4 : rows.filter((r) => r.usd > 0).length < 4;
    const shown = isTeam ? (bars ? rows.slice(0, 5) : visible.slice(0, MOST_TILES)) : rows.slice(0, MOST_TILES);
    const ids = new Set(shown.map((r) => r.id));
    // People further down the list were not asked for. The rest of the total is theirs.
    const restUsd = isTeam ? total - shown.reduce((n, r) => n + r.usd, 0) : 0;

    const perUnit = home.scope.scopeType === 'org';
    const groups: TileGroup[] = (() => {
      if (!perUnit) {
        return [
          ...shown.map((r) => ({ id: r.id, label: r.name, color: placeColor(home, tree, isTeam ? r.unitId : r.id), tiles: [tile(r)] })),
          ...(!bars && restUsd > 0.005
            ? [{ id: 'rest', label: 'Other users', color: NEUTRAL_COLOR, tiles: [{ id: 'rest', label: 'Other users', value: restUsd, capPct: null }] }]
            : []),
        ];
      }
      const unitTotals = new Map<string, number>();
      for (const r of rows) unitTotals.set(r.unitId, (unitTotals.get(r.unitId) ?? 0) + r.usd);
      const unitIds = [...unitTotals.keys()].sort((a, b) => (unitTotals.get(b) ?? 0) - (unitTotals.get(a) ?? 0));
      const keptUnitIds =
        unitIds.length <= 5
          ? unitIds
          : (() => {
              const major = unitIds.filter((id, i) => i < 4 && (unitTotals.get(id) ?? 0) >= total * 0.04);
              const picked = major.length >= 2 ? major : unitIds.slice(0, 4);
              // Do not group a lone remaining unit into "1 other units".
              return unitIds.length - picked.length === 1 ? unitIds : picked;
            })();
      const keptSet = new Set(keptUnitIds);
      const otherUnits = unitIds.filter((id) => !keptSet.has(id));
      const result: TileGroup[] = keptUnitIds.map((unitId) => {
        const inUnit = rows.filter((r) => r.unitId === unitId);
        const unitShown = inUnit.filter((r) => ids.has(r.id) && (bars || rows.length <= MOST_TILES || r.usd >= total * 0.025));
        const unitShownSet = new Set(unitShown.map((r) => r.id));
        const left = inUnit.filter((r) => !unitShownSet.has(r.id));
        const leftUsd = left.reduce((n, r) => n + r.usd, 0);
        return {
          id: unitId,
          label: units.get(unitId) ?? 'Archived business unit',
          color: colorFor('unit', unitId),
          tiles: [
            ...unitShown.map(tile),
            ...(leftUsd > 0
              ? [{ id: `${unitId}:rest`, label: `${left.length} smaller ${left.length === 1 ? 'team' : 'teams'}`, value: leftUsd, capPct: null }]
              : []),
          ],
        };
      });
      if (otherUnits.length > 0) {
        const otherRows = rows.filter((r) => !keptSet.has(r.unitId));
        const otherUsd = otherRows.reduce((n, r) => n + r.usd, 0);
        if (otherUsd > 0) {
          result.push({
            id: 'other-units',
            label: `${otherUnits.length} other business units`,
            color: NEUTRAL_COLOR,
            tiles: [
              {
                id: 'other-units:rest',
                label: `${otherRows.length} smaller ${otherRows.length === 1 ? 'team' : 'teams'}`,
                value: otherUsd,
                capPct: null,
              },
            ],
          });
        }
      }
      return result;
    })();
    const everyone = people?.data?.total ?? rows.length;
    const table: VizTable = {
      columns: [
        { label: isTeam ? 'User' : 'Team' },
        { label: 'Spent this month', align: 'right' },
        ...(isTeam
          ? past
            ? []
            : [{ label: 'Daily allowance', align: 'right' as const }]
          : [{ label: 'Monthly pool', align: 'right' as const }, { label: 'Used', align: 'right' as const }]),
        ...(isTeam || past ? [] : [{ label: 'Projected limit date', align: 'right' as const }]),
      ],
      rows: [
        ...rows.map((r) => [
          r.name,
          formatMoney(r.usd),
          ...(isTeam
            ? past
              ? []
              : [r.dailyLimitUsd !== null && r.dailyLimitUsd !== undefined ? `${formatMoney(r.dailyLimitUsd)}/day` : 'No daily cap']
            : [r.capUsd ? formatMoney(r.capUsd) : 'Uncapped', r.capUsd ? `${Math.round(usedPct(r) ?? 0)}%` : '']),
          ...(isTeam || past ? [] : [r.stopsOn ? shortDay(r.stopsOn) : '']),
        ]),
        ...(everyone > rows.length
          ? [
              isTeam
                ? ['Other users', formatMoney(Math.max(0, total - rows.reduce((n, r) => n + r.usd, 0))), ...(past ? [] : [''])]
                : ['Other users', formatMoney(Math.max(0, total - rows.reduce((n, r) => n + r.usd, 0))), '', ''],
            ]
          : []),
      ],
    };
    return { groups, rows, table, bars, rest: bars && restUsd > 0.005 ? { usd: restUsd, count: everyone - shown.length } : null };
  }, [home, series.data, people?.data, tree, isTeam, total, colorVersion]);

  // Two or three bars leave room to show how those teams got there.
  const days = series.data?.days ?? [];
  const lines =
    bars && !isTeam && home.dailySeries.filter((d) => d.totalUsd > 0).length > FEW_DAYS
      ? (series.data?.spendByChild ?? []).filter((c) => c.scopeType === 'team' && c.totalUsd > 0).sort((a, b) => b.totalUsd - a.totalUsd)
      : [];

  const finding =
    total <= 0
      ? null
      : ((home.isPastMonth || isTeam
          ? null
          : describeCapsRunningOut(rows.filter((r) => r.usd > 0).map((r) => ({ name: r.name, usedPct: usedPct(r), stopsOn: r.stopsOn })))) ??
        describeLargestShare(rows, total));

  return (
    <Card
      span={span}
      wide
      icon={Layers}
      title={isTeam ? 'Spend by user' : 'Spend by team'}
      finding={source.data ? finding : null}
      info={
        isTeam
          ? 'Tile area reflects spend this month. Select a tile to inspect that user’s costs.'
          : 'Tile area reflects spend. Each bar tracks monthly budget pool utilization and turns red when a limit is reached or projected to be exceeded. Select a tile to inspect that team.'
      }
      testId="home-teams-card"
    >
      {source.error && !source.data ? (
        <LoadError what={isTeam ? 'Users' : 'Teams'} detail={source.error} onRetry={source.reload} />
      ) : !source.data ? (
        <Skeleton className="h-[334px] w-full" />
      ) : rows.length === 0 || total <= 0 ? (
        <EmptyArt size="sm" title="No spend recorded yet" detail={`Spend breakdown appears once ${isTeam ? 'users' : 'teams'} record usage.`} />
      ) : (
        <>
          <TileMap
            label={isTeam ? 'Spend by user' : 'Spend by team'}
            groups={groups}
            bars={bars}
            height={HEIGHT}
            table={table}
            header={
              home.scope.scopeType === 'org' && groups.length > 1 ? undefined : (
                <p className="text-small text-mid">{isTeam ? (bars ? 'Top spenders' : 'By user') : 'By team'}</p>
              )
            }
          />
          {home.scope.scopeType === 'org' && groups.length > 1 ? (
            <Legend className="mt-3" items={groups.map((g) => ({ label: g.label, color: g.color }))} />
          ) : null}
          {rest ? (
            <p className="mt-3 flex justify-between gap-3 border-t border-line pt-3 text-small text-mid">
              <span>
                {formatCount(rest.count)} other {rest.count === 1 ? 'user' : 'users'}
              </span>
              <b className="font-mono-tabular font-semibold text-ink">{formatMoney(rest.usd)}</b>
            </p>
          ) : null}
          {lines.length > 0 ? (
            <figure className="mt-4">
              <figcaption className="mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-small text-mid">
                Spend by day
                {lines.length > 1 ? (
                  <Legend items={lines.map((c) => ({ label: c.scopeName, color: placeColor(home, tree, c.scopeId) }))} />
                ) : null}
              </figcaption>
              <TrendChart
                label="Spend by day and team"
                x={days.map(shortDay)}
                series={lines.map((c) => ({ id: c.scopeId, label: c.scopeName, values: c.values, color: placeColor(home, tree, c.scopeId) }))}
                todayIsPartial={!home.isPastMonth}
                height={170}
              />
            </figure>
          ) : null}
        </>
      )}
    </Card>
  );
}

