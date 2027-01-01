import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  resolvePersonBudgetStatus,
  type BudgetStatus,
  type BusinessUnitNode,
  type PaginatedUsersFacets,
  type PaginatedUsersResponse,
} from '@agy/shared';
import {
  ArrowDownRight,
  Ban,
  ChartNoAxesColumn,
  Check,
  CirclePlus,
  RotateCcw,
  SlidersHorizontal,
  UserRound,
  Wallet,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import { getSeries } from '../../api/series';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatUsdSubtitle, pluralize } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { PeopleRiskQuadrantCard } from '../people/PeopleRiskQuadrantCard';
import { NeedsALookCard, type PeopleScope } from '../people/PeopleSummary';
import { CapMeter, Legend, SplitBar, type SplitPart } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { colorFor, useColorVersion } from '../ui/colors';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { FilterSelect, SearchBox } from '../ui/FilterBar';
import { Segmented } from '../ui/KpiTabs';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import { Sparkline, formatMoney, formatPercentWhole } from '../viz';
import {
  describeParentCap,
  formatCapMoney,
  personalCapPercent,
  usedPercent,
  type DirectoryPerson,
  type FlatTeam,
} from './budgetsUtils';

type UserCapStatusFilter = 'all' | 'alert' | 'downgraded' | 'blocked' | 'dormant';
type UserCapSort = 'utilization_desc' | 'spend_desc' | 'name_asc';

const STATUS_CHIPS: Record<BudgetStatus, { tone: Tone; icon?: LucideIcon; label: string }> = {
  healthy: { tone: 'good', icon: Check, label: 'On track' },
  alert: { tone: 'warn', label: 'Near limit' },
  downgraded: { tone: 'hot', icon: ArrowDownRight, label: 'Downgraded' },
  blocked: { tone: 'bad', icon: Ban, label: 'Limit reached' },
};

const NOT_PHONE = 'max-sm:hidden';
const WIDE_ONLY = 'max-[1399px]:hidden';
const NARROW_ONLY = 'min-[1400px]:hidden';

function parseUserCapStatus(raw?: string): UserCapStatusFilter {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'alert':
    case 'near_cap':
      return 'alert';
    case 'downgraded':
      return 'downgraded';
    case 'blocked':
    case 'stopped':
      return 'blocked';
    case 'dormant':
      return 'dormant';
    default:
      return 'all';
  }
}

type Trends = { days: string[]; byPerson: Map<string, number[]> };

function usePersonTrends(ids: readonly string[], version: number) {
  const [trends, setTrends] = useState<Trends | null>(null);
  const [failed, setFailed] = useState(false);
  const key = ids.join(',');
  useEffect(() => {
    if (!key) {
      setTrends(null);
      return;
    }
    const controller = new AbortController();
    setFailed(false);
    getSeries(['spend_by_person'], { range: 'mtd', userIds: key.split(',') }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setTrends({
            days: res.days,
            byPerson: new Map((res.spendByPerson ?? []).map((r) => [r.userId, r.values])),
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [key, version]);
  return { trends, failed };
}

function CapHealthSummaryCard({
  facets,
  loading,
  activeStatus,
  onSelectStatus,
}: {
  facets: PaginatedUsersFacets | null;
  loading: boolean;
  activeStatus: UserCapStatusFilter;
  onSelectStatus: (next: UserCapStatusFilter) => void;
}) {
  const activeCount = facets?.active ?? 0;
  const customCount = facets?.customCapCount ?? null;
  const inheritedCount = customCount !== null ? Math.max(0, activeCount - customCount) : null;
  const pressured = facets ? facets.alert + facets.downgraded + facets.blocked : 0;

  const parts: SplitPart[] = facets
    ? [
        {
          id: 'healthy',
          label: 'On track',
          value: facets.healthy,
          color: 'var(--good-fill)',
          display: facets.healthy.toLocaleString('en-US'),
        },
        {
          id: 'alert',
          label: 'Near limit',
          value: facets.alert,
          color: 'var(--warn-fill)',
          display: facets.alert.toLocaleString('en-US'),
        },
        {
          id: 'downgraded',
          label: 'Downgraded',
          value: facets.downgraded,
          color: 'var(--hot-fill)',
          display: facets.downgraded.toLocaleString('en-US'),
        },
        {
          id: 'blocked',
          label: 'Limit reached',
          value: facets.blocked,
          color: 'var(--bad-fill)',
          display: facets.blocked.toLocaleString('en-US'),
        },
      ]
    : [];

  const finding = !facets
    ? null
    : activeCount === 0
      ? 'No active users in this scope.'
      : pressured > 0
        ? `**${pressured.toLocaleString('en-US')}** of **${activeCount.toLocaleString('en-US')}** active users are near, downgraded, or at their daily allowance or pool cap.`
        : `All **${activeCount.toLocaleString('en-US')}** active users are comfortably within their daily allowance.`;

  return (
    <Card
      span={7}
      wide
      icon={Wallet}
      tone={pressured > 0 ? 'warn' : 'good'}
      title="Daily allowance health"
      finding={finding}
      info="Live daily allowance and pool cap posture across all active users in the selected scope. Click any cap status chip below to filter the table."
      testId="budget-user-caps-health"
    >
      {loading && !facets ? (
        <Skeleton className="h-[156px] w-full" />
      ) : !facets || activeCount === 0 ? (
        <EmptyArt size="sm" scene="list" title="No active users in this scope" />
      ) : (
        <div className="flex flex-1 flex-col justify-between gap-4">
          <div className="space-y-2.5">
            <SplitBar
              height={14}
              label="Active users by personal budget status"
              parts={parts}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Legend items={parts} />
              <div className="flex flex-wrap items-center gap-1.5">
                {(['alert', 'downgraded', 'blocked'] as const).map((statusKey) => {
                  const count = facets[statusKey];
                  if (count === 0) return null;
                  const meta = STATUS_CHIPS[statusKey];
                  const selected = activeStatus === statusKey;
                  return (
                    <button
                      key={statusKey}
                      type="button"
                      onClick={() => onSelectStatus(selected ? 'all' : statusKey)}
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-caption font-medium transition-colors',
                        selected
                          ? 'border-plot bg-accent-subtle text-plot'
                          : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                      )}
                    >
                      {meta.label}
                      <span className="font-mono-tabular">{count.toLocaleString('en-US')}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <dl className="grid grid-cols-3 gap-3 border-t border-line pt-3">
            <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
              <dt className="text-caption text-muted">Active users</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {activeCount.toLocaleString('en-US')}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
              <dt className="text-caption text-muted">Custom overrides</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {customCount !== null ? customCount.toLocaleString('en-US') : '—'}
              </dd>
            </div>
            <div className="rounded-xl border border-line bg-paper/60 px-3 py-2">
              <dt className="text-caption text-muted">Using defaults</dt>
              <dd className="mt-0.5 font-mono-tabular text-lead font-semibold text-secondary-ink">
                {inheritedCount !== null ? inheritedCount.toLocaleString('en-US') : '—'}
              </dd>
            </div>
          </dl>
        </div>
      )}
    </Card>
  );
}

export interface BudgetUserCapsViewProps {
  units: readonly BusinessUnitNode[];
  teams: readonly FlatTeam[];
  version: number;
  onEditCap: (person: DirectoryPerson) => void;
  onTopUp: (person: DirectoryPerson, mode: 'emergency' | 'request') => void;
  onBulkCaps: (options: {
    selectedUsers: DirectoryPerson[];
    unitId?: string;
    teamId?: string;
    resetToInherited?: boolean;
  }) => void;
  /** Optional preloaded paginated response (used in unit tests). */
  initialData?: PaginatedUsersResponse | null;
}

/** Per-user monthly & daily caps, utilization risk scatter, and bulk cap controls. */
export function BudgetUserCapsView({
  units,
  teams,
  version,
  onEditCap,
  onTopUp,
  onBulkCaps,
  initialData = null,
}: BudgetUserCapsViewProps) {
  useColorVersion();
  const { route, navigate, setParams } = useRoute();
  const { role, can, userId, buId: sessionBuId, teamId: sessionTeamId } = useSession();

  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  const query = (route.params.q ?? '').trim();
  const statusFilter = parseUserCapStatus(route.params.status);

  const routeScopeType = route.params.scopeType;
  const routeScopeId = route.params.scopeId;

  const selectedBuId = useMemo(() => {
    if (isBuAdmin && sessionBuId) return sessionBuId;
    if (isTeamManager) {
      const ownTeam = teams.find((t) => t.teamId === sessionTeamId);
      return ownTeam?.buId ?? sessionBuId ?? '';
    }
    if (routeScopeType === 'bu' && routeScopeId) return routeScopeId;
    if (routeScopeType === 'team' && routeScopeId) {
      return teams.find((t) => t.teamId === routeScopeId)?.buId ?? '';
    }
    return '';
  }, [isBuAdmin, isTeamManager, sessionBuId, sessionTeamId, routeScopeType, routeScopeId, teams]);

  const selectedTeamId = useMemo(() => {
    if (isTeamManager && sessionTeamId) return sessionTeamId;
    if (routeScopeType === 'team' && routeScopeId) return routeScopeId;
    return '';
  }, [isTeamManager, sessionTeamId, routeScopeType, routeScopeId]);

  const [sort, setSort] = useState<UserCapSort>('utilization_desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [selectedMap, setSelectedMap] = useState<Map<string, DirectoryPerson>>(() => new Map());

  const [data, setData] = useState<PaginatedUsersResponse | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  const filterKey = `${query}|${selectedBuId}|${selectedTeamId}|${statusFilter}|${sort}|${pageSize}`;
  useEffect(() => {
    setPage(1);
    setSelectedMap(new Map());
  }, [filterKey]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    getPaginatedUsers(
      {
        q: query || undefined,
        buId: selectedBuId || undefined,
        teamId: selectedTeamId || undefined,
        userStatus: 'active',
        budgetStatus:
          statusFilter === 'alert' || statusFilter === 'downgraded' || statusFilter === 'blocked'
            ? statusFilter
            : undefined,
        maxSpendUsd: statusFilter === 'dormant' ? 0.005 : undefined,
        sortBy: sort,
        page,
        pageSize,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load user caps.');
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [query, selectedBuId, selectedTeamId, statusFilter, sort, page, pageSize, version, retryCount]);

  const people = data?.items ?? [];
  const { trends, failed: trendsFailed } = usePersonTrends(
    people.map((p) => p.userId),
    version,
  );

  const capUsageByScopeId = useMemo(() => {
    const map = new Map<string, number>();
    for (const bu of units) {
      map.set(bu.buId, usedPercent(bu));
      for (const tm of bu.teams) {
        map.set(tm.teamId, usedPercent(tm));
      }
    }
    return map;
  }, [units]);

  const scopeForCards = useMemo<PeopleScope>(() => {
    if (selectedTeamId) {
      return { scopeType: 'team', scopeId: selectedTeamId, buId: selectedBuId || undefined, teamId: selectedTeamId };
    }
    if (selectedBuId) {
      return { scopeType: 'bu', scopeId: selectedBuId, buId: selectedBuId };
    }
    return {};
  }, [selectedBuId, selectedTeamId]);

  const teamsInSelectedBu = useMemo(
    () => (selectedBuId ? teams.filter((t) => t.buId === selectedBuId && t.active) : teams.filter((t) => t.active)),
    [teams, selectedBuId],
  );

  const canEditPersonCap = useCallback(
    (person: DirectoryPerson): boolean => {
      if (!can.canEditMemberCaps) return false;
      if (!isOrgAdmin && userId && person.userId === userId) return false;
      if (isBuAdmin && person.role === 'org_admin') return false;
      if (isTeamManager && (person.role === 'org_admin' || person.role === 'bu_admin')) return false;
      return true;
    },
    [can.canEditMemberCaps, isOrgAdmin, isBuAdmin, isTeamManager, userId],
  );

  const selectionBlockedReason = useCallback(
    (person: DirectoryPerson): string | null => {
      if (!can.canEditMemberCaps) return 'Your role cannot edit user caps.';
      if (!isOrgAdmin && userId && person.userId === userId) {
        return 'Segregation of duties: you cannot edit your own personal cap.';
      }
      if (isBuAdmin && person.role === 'org_admin') {
        return 'Organization admin caps can only be edited by an organization admin.';
      }
      if (isTeamManager && (person.role === 'org_admin' || person.role === 'bu_admin')) {
        return 'Administrator caps cannot be edited by a team manager.';
      }
      return null;
    },
    [can.canEditMemberCaps, isOrgAdmin, isBuAdmin, isTeamManager, userId],
  );

  const selectableOnPage = useMemo(
    () => people.filter((p) => selectionBlockedReason(p) === null),
    [people, selectionBlockedReason],
  );
  const allOnPageSelected =
    selectableOnPage.length > 0 && selectableOnPage.every((p) => selectedMap.has(p.userId));
  const someOnPageSelected =
    selectableOnPage.some((p) => selectedMap.has(p.userId)) && !allOnPageSelected;

  const toggleOne = (person: DirectoryPerson) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(person.userId)) next.delete(person.userId);
      else next.set(person.userId, person);
      return next;
    });
  };

  const toggleAllOnPage = () => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (allOnPageSelected) {
        for (const p of selectableOnPage) next.delete(p.userId);
      } else {
        for (const p of selectableOnPage) next.set(p.userId, p);
      }
      return next;
    });
  };

  const selectedUsers = useMemo(() => [...selectedMap.values()], [selectedMap]);

  const setUnitFilter = (nextBuId: string) => {
    if (!nextBuId) {
      setParams({ scopeType: undefined, scopeId: undefined }, { replace: true });
    } else {
      setParams({ scopeType: 'bu', scopeId: nextBuId }, { replace: true });
    }
  };

  const setTeamFilter = (nextTeamId: string) => {
    if (!nextTeamId) {
      if (selectedBuId) setParams({ scopeType: 'bu', scopeId: selectedBuId }, { replace: true });
      else setParams({ scopeType: undefined, scopeId: undefined }, { replace: true });
    } else {
      setParams({ scopeType: 'team', scopeId: nextTeamId }, { replace: true });
    }
  };

  const setStatusFilter = (next: UserCapStatusFilter) => {
    setParams({ status: next === 'all' ? undefined : next }, { replace: true });
  };

  const hasFilters = Boolean(query || statusFilter !== 'all' || (!isBuAdmin && !isTeamManager && (selectedBuId || selectedTeamId)) || (isBuAdmin && selectedTeamId));

  const clearFilters = () => {
    setParams(
      {
        q: undefined,
        status: undefined,
        scopeType: undefined,
        scopeId: undefined,
      },
      { replace: true },
    );
  };

  const boostModeForPerson = useCallback(
    (person: DirectoryPerson): 'emergency' | 'request' | null => {
      const isSelfNonOrgAdmin = Boolean(!isOrgAdmin && userId && person.userId === userId);
      const isHigherAdminForBu = isBuAdmin && person.role === 'org_admin';
      if (isHigherAdminForBu) return null;
      if (isTeamManager && (person.role === 'org_admin' || person.role === 'bu_admin')) return null;
      if (can.canIssueEmergencyTopUp && !isSelfNonOrgAdmin) return 'emergency';
      if (role === 'team_manager' || (isBuAdmin && isSelfNonOrgAdmin)) return 'request';
      return null;
    },
    [can.canIssueEmergencyTopUp, isOrgAdmin, isBuAdmin, isTeamManager, role, userId],
  );

  const buildRowMenu = (person: DirectoryPerson): MenuItem[] => {
    const items: MenuItem[] = [];
    const boostMode = boostModeForPerson(person);
    if (boostMode === 'emergency') {
      items.push({
        id: 'topup',
        label: 'Boost daily allowance',
        icon: CirclePlus,
        onSelect: () => onTopUp(person, 'emergency'),
      });
    } else if (boostMode === 'request') {
      items.push({
        id: 'request-topup',
        label: 'Request daily boost',
        icon: CirclePlus,
        onSelect: () => onTopUp(person, 'request'),
      });
    }
    items.push(
      {
        id: 'costs',
        label: 'View costs',
        icon: ChartNoAxesColumn,
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'user', scopeId: person.userId } }),
      },
      {
        id: 'people',
        label: 'Open in People',
        icon: UserRound,
        onSelect: () => navigate({ page: 'people', params: { q: person.email } }),
      },
    );
    return items;
  };

  const facets = data?.facets ?? null;
  const hideTeamColumn = isTeamManager;

  return (
    <div className="space-y-[18px]" data-testid="budget-user-caps-view">
      <Grid>
        <NeedsALookCard
          scope={scopeForCards}
          version={version}
          onSelect={(person) => {
            if (canEditPersonCap(person)) onEditCap(person);
            else navigate({ page: 'costs', params: { scopeType: 'user', scopeId: person.userId } });
          }}
          onSeeAll={() => {
            setSort('utilization_desc');
            setStatusFilter('alert');
          }}
          connectLink={can.canManageIdentityAndSync}
        />

        <CapHealthSummaryCard
          facets={facets}
          loading={loading}
          activeStatus={statusFilter}
          onSelectStatus={setStatusFilter}
        />

        <PeopleRiskQuadrantCard
          people={people}
          onSelectPerson={(person) => {
            if (canEditPersonCap(person)) onEditCap(person);
            else navigate({ page: 'costs', params: { scopeType: 'user', scopeId: person.userId } });
          }}
        />

        <Card flush span={12} title="User caps & allowances" testId="budget-user-caps-table-card">
          <div className="flex flex-wrap items-center gap-2.5 px-4 py-3.5">
            <SearchBox
              value={query}
              onChange={(q) => setParams({ q: q || undefined }, { replace: true })}
              label="Search users by name or email"
              placeholder="Search name or email"
              testId="budget-user-caps-search"
            />

            {!isBuAdmin && !isTeamManager && units.length > 0 ? (
              <FilterSelect
                label="Filter by business unit"
                testId="budget-user-caps-bu-filter"
                allLabel="All units"
                value={selectedBuId}
                options={units
                  .filter((u) => u.active)
                  .map((u) => ({ id: u.buId, label: u.name }))}
                onChange={setUnitFilter}
                className="min-w-[144px] max-w-[180px]"
                selectClassName="truncate"
              />
            ) : null}

            {!isTeamManager && teamsInSelectedBu.length > 0 ? (
              <FilterSelect
                label="Filter by team"
                testId="budget-user-caps-team-filter"
                allLabel="All teams"
                value={selectedTeamId}
                options={teamsInSelectedBu.map((tm) => ({ id: tm.teamId, label: tm.name }))}
                onChange={setTeamFilter}
                className="min-w-[144px] max-w-[180px]"
                selectClassName="truncate"
              />
            ) : null}

            <Segmented
              label="Filter by cap status"
              testId="budget-user-caps-status-filter"
              value={statusFilter}
              onChange={setStatusFilter}
              options={[
                { id: 'all', label: 'All' },
                { id: 'alert', label: 'Near limit', count: facets?.alert },
                { id: 'downgraded', label: 'Downgraded', count: facets?.downgraded },
                { id: 'blocked', label: 'Limit reached', count: facets?.blocked },
                { id: 'dormant', label: 'Dormant ($0)' },
              ]}
            />

            <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
              <FilterSelect
                label="Sort users"
                testId="budget-user-caps-sort"
                value={sort}
                defaultValue="utilization_desc"
                options={[
                  { value: 'utilization_desc', label: 'Highest utilization' },
                  { value: 'spend_desc', label: 'Highest spend' },
                  { value: 'name_asc', label: 'Name (A–Z)' },
                ]}
                onChange={(next) => setSort(next as UserCapSort)}
                className="min-w-[172px]"
              />
              {hasFilters ? (
                <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                  Clear
                </button>
              ) : null}
            </div>
          </div>

          {can.canEditMemberCaps && selectedUsers.length > 0 ? (
            <div
              data-testid="budget-user-caps-bulk-bar"
              className="anim-fade flex flex-wrap items-center gap-2.5 border-y border-accent-border bg-accent-subtle/60 px-4 py-2.5"
            >
              <span className="text-small font-semibold text-plot">
                {pluralize(selectedUsers.length, 'person', 'people')} selected
              </span>
              <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                <button
                  type="button"
                  data-testid="btn-bulk-set-user-cap"
                  onClick={() =>
                    onBulkCaps({
                      selectedUsers,
                      unitId: selectedBuId || undefined,
                      teamId: selectedTeamId || undefined,
                      resetToInherited: false,
                    })
                  }
                  className="ledger-btn-primary ledger-btn-sm"
                >
                  <SlidersHorizontal className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Set cap
                </button>
                <button
                  type="button"
                  data-testid="btn-bulk-reset-user-cap"
                  onClick={() =>
                    onBulkCaps({
                      selectedUsers,
                      unitId: selectedBuId || undefined,
                      teamId: selectedTeamId || undefined,
                      resetToInherited: true,
                    })
                  }
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  <RotateCcw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Reset to default
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedMap(new Map())}
                  aria-label="Clear selection"
                  className="inline-flex size-7 items-center justify-center rounded-lg text-mid hover:bg-well hover:text-ink"
                >
                  <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : null}

          {error && !data ? (
            <div className="px-4 pb-4">
              <LoadError
                what="User caps"
                detail={error}
                onRetry={() => setRetryCount((c) => c + 1)}
              />
            </div>
          ) : loading && !data ? (
            <div className="space-y-2 px-4 pb-4">
              <Skeleton className="h-12 w-full rounded-xl" />
              <Skeleton className="h-12 w-full rounded-xl" />
              <Skeleton className="h-12 w-full rounded-xl" />
            </div>
          ) : people.length === 0 ? (
            <div className="border-t border-line px-4 py-4">
              <EmptyArt
                size="sm"
                scene={hasFilters ? 'search' : 'list'}
                title={hasFilters ? 'No users match these filters' : 'No active users yet'}
                detail={
                  hasFilters
                    ? 'Try clearing filters or searching for another name or email.'
                    : 'Active users and their monthly caps appear here.'
                }
                action={
                  hasFilters ? (
                    <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                      Clear filters
                    </button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <Table
              label="User caps and allowances"
              bare
              testId="budget-user-caps-table"
              className={cn(
                '[&>div:first-child]:overflow-x-auto [&_td]:px-2! [&_th]:px-2! [&_table]:min-w-[360px]',
                hideTeamColumn ? 'sm:[&_table]:min-w-[660px]' : 'sm:[&_table]:min-w-[800px]',
              )}
              footer={
                data && (data.total > pageSize || page > 1) ? (
                  <PaginationBar
                    page={page}
                    pageSize={pageSize}
                    total={data.total}
                    totalPages={Math.max(1, data.totalPages)}
                    itemLabel="users"
                    onPageChange={setPage}
                    onPageSizeChange={(nextSize) => {
                      setPageSize(nextSize);
                      setPage(1);
                    }}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  {can.canEditMemberCaps ? (
                    <Th className="w-8 pl-3.5!">
                      <input
                        type="checkbox"
                        aria-label="Select everyone on this page"
                        data-testid="budget-users-select-all"
                        checked={allOnPageSelected}
                        disabled={selectableOnPage.length === 0}
                        ref={(el) => {
                          if (el) el.indeterminate = someOnPageSelected;
                        }}
                        onChange={toggleAllOnPage}
                        className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                      />
                    </Th>
                  ) : null}
                  <Th
                    sorted={sort === 'name_asc' ? 'asc' : null}
                    onSort={() => setSort('name_asc')}
                    className={can.canEditMemberCaps ? undefined : 'pl-3.5!'}
                  >
                    Person
                  </Th>
                  {hideTeamColumn ? null : <Th className={NOT_PHONE}>Team</Th>}
                  <Th className={NOT_PHONE}>Daily trend</Th>
                  <Th
                    align="right"
                    className={WIDE_ONLY}
                    sorted={sort === 'spend_desc' ? 'desc' : null}
                    onSort={() => setSort('spend_desc')}
                  >
                    Spent this month
                  </Th>
                  <Th
                    className="w-[20%] min-w-[168px]"
                    sorted={sort === 'utilization_desc' ? 'desc' : null}
                    onSort={() => setSort('utilization_desc')}
                  >
                    Daily allowance
                  </Th>
                  <Th className={NOT_PHONE}>Budget status</Th>
                  <Th className="sticky right-0 z-[3] border-l border-line bg-head pl-3! pr-3.5! shadow-[-6px_0_12px_-6px_rgb(16_24_40/0.12)] dark:shadow-[-6px_0_12px_-6px_rgb(0_0_0/0.45)]">
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {people.map((person) => {
                  const selected = selectedMap.has(person.userId);
                  const blockedReason = selectionBlockedReason(person);
                  const editable = canEditPersonCap(person);
                  const boostMode = boostModeForPerson(person);
                  const uncapped = Boolean(person.monthlyUncapped || person.policy.monthlyUncapped);
                  const hasDailyCap =
                    person.dailyLimitUsd !== null && person.dailyLimitUsd !== undefined;
                  const meterPct = personalCapPercent(person);
                  const statusKey = resolvePersonBudgetStatus(
                    person.effectiveStatus ?? person.status,
                    person.status,
                  );
                  const statusMeta = STATUS_CHIPS[statusKey];
                  const above = describeParentCap(person, capUsageByScopeId);
                  const values = trends?.byPerson.get(person.userId);
                  const spendEl = (
                    <span
                      title={formatUsdSubtitle(person.monthlySpendUsd, 2) ?? undefined}
                      className="font-mono-tabular font-semibold text-ink"
                    >
                      {formatMoney(person.monthlySpendUsd)}
                    </span>
                  );

                  return (
                    <tr
                      key={person.userId}
                      data-testid={`budget-user-row-${person.userId}`}
                      data-selected={selected || undefined}
                      className="group"
                    >
                      {can.canEditMemberCaps ? (
                        <td className="pl-3.5!">
                          <input
                            type="checkbox"
                            aria-label={`Select ${person.displayName}`}
                            data-testid={`budget-user-select-${person.userId}`}
                            checked={selected}
                            disabled={blockedReason !== null}
                            title={blockedReason ?? undefined}
                            onChange={() => toggleOne(person)}
                            className="block size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                          />
                        </td>
                      ) : null}

                      <td className={can.canEditMemberCaps ? undefined : 'pl-3.5!'}>
                        <div className="flex items-center gap-2">
                          <Face name={person.displayName} />
                          <div className="min-w-0">
                            <p className="max-w-[180px] truncate font-semibold text-ink" title={person.displayName}>
                              {person.displayName}
                            </p>
                            <p className="max-w-[190px] truncate text-caption text-muted" title={person.email}>
                              {person.email}
                            </p>
                            {!hideTeamColumn ? (
                              <p className="truncate text-caption text-muted sm:hidden">{person.teamName}</p>
                            ) : null}
                          </div>
                        </div>
                      </td>

                      {hideTeamColumn ? null : (
                        <td className={NOT_PHONE}>
                          <div className="flex max-w-[190px] items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              style={{ background: colorFor('unit', person.buId) }}
                              className="size-2 shrink-0 rounded-[3px]"
                            />
                            <span title={person.teamName} className="truncate text-ink">
                              {person.teamName}
                            </span>
                          </div>
                          <p title={person.buName} className="max-w-[175px] truncate pl-3.5 text-caption text-muted">
                            {person.buName}
                          </p>
                        </td>
                      )}

                      <td className={NOT_PHONE}>
                        {values?.some((v) => v > 0) ? (
                          <span className="block w-[72px]">
                            <Sparkline
                              values={values}
                              color={colorFor('unit', person.buId)}
                              label={`${person.displayName}, spend per day this month`}
                            />
                          </span>
                        ) : values || trendsFailed || person.monthlySpendUsd <= 0 ? (
                          <span className="text-caption text-muted">
                            {trendsFailed && person.monthlySpendUsd > 0 ? 'Not loaded' : 'No spend'}
                          </span>
                        ) : (
                          <Skeleton className="h-7 w-[72px]" />
                        )}
                      </td>

                      <td className={cn('text-right whitespace-nowrap', WIDE_ONLY)}>{spendEl}</td>

                      <td>
                        <div className="mb-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-muted">
                          {hasDailyCap ? (
                            <span
                              className="whitespace-nowrap font-mono-tabular"
                              title={`Today: ${formatMoney(person.dailySpendUsd)} of ${formatCapMoney(person.dailyLimitUsd)} daily allowance`}
                            >
                              <strong className="font-semibold text-ink">
                                {formatMoney(person.dailySpendUsd)}
                              </strong>{' '}
                              / {formatCapMoney(person.dailyLimitUsd)}/d
                            </span>
                          ) : !uncapped && person.effectiveLimitUsd > 0 ? (
                            <span className="whitespace-nowrap font-mono-tabular">
                              {formatPercentWhole(usedPercent(person))} of {formatCapMoney(person.effectiveLimitUsd)}/mo
                            </span>
                          ) : (
                            <span className="whitespace-nowrap">No daily cap</span>
                          )}
                          <span
                            data-testid={`budget-user-allowance-${person.userId}`}
                            title={
                              person.policy.allowanceSource === 'custom'
                                ? 'Custom individual cap override'
                                : 'Inherits company, unit, or team default allowance'
                            }
                            className={cn(
                              'inline-flex h-[18px] shrink-0 items-center rounded-full border px-1.5 text-caption font-medium',
                              person.policy.allowanceSource === 'custom'
                                ? 'border-status-alert-border bg-warn-soft text-warn'
                                : 'border-line bg-well text-mid',
                            )}
                          >
                            {person.policy.allowanceSource === 'custom' ? 'Custom' : 'Default'}
                          </span>
                          {person.activeTopupUsd > 0 ? (
                            <span className="whitespace-nowrap font-mono-tabular font-medium text-positive">
                              +{formatCapMoney(person.activeTopupUsd)}/d
                            </span>
                          ) : null}
                        </div>
                        <CapMeter
                          usedPct={meterPct}
                          thresholds={{
                            warn: person.policy.alertPct1,
                            cheaper: person.policy.downgradePct,
                          }}
                          label={person.displayName}
                        />
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-caption text-muted">
                          <span className={cn('font-mono-tabular', NARROW_ONLY)}>
                            Month: {spendEl}
                          </span>
                          {!uncapped && person.effectiveLimitUsd > 0 && hasDailyCap ? (
                            <span className="font-mono-tabular">
                              Monthly ceiling {formatCapMoney(person.effectiveLimitUsd)}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td className={NOT_PHONE}>
                        <div className="flex flex-col items-start gap-1">
                          <Chip tone={statusMeta.tone} icon={statusMeta.icon}>
                            {statusMeta.label}
                          </Chip>
                          {above ? (
                            <span className={cn('text-caption font-medium', above.toneClass)}>
                              {above.label}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td
                        data-testid={`budget-user-actions-${person.userId}`}
                        className={cn(
                          'sticky right-0 z-[1] border-l border-line pl-3! pr-3.5! text-right whitespace-nowrap shadow-[-6px_0_12px_-6px_rgb(16_24_40/0.12)] transition-colors dark:shadow-[-6px_0_12px_-6px_rgb(0_0_0/0.45)]',
                          selected
                            ? 'bg-[color-mix(in_srgb,var(--plot-fill)_8%,var(--card))] group-hover:bg-row-hover'
                            : 'bg-card group-hover:bg-row-hover',
                        )}
                      >
                        <div className="inline-flex items-center justify-end gap-1">
                          {statusKey !== 'healthy' && boostMode ? (
                            <button
                              type="button"
                              data-testid={`btn-boost-user-${person.userId}`}
                              aria-label={`${boostMode === 'emergency' ? 'Boost today' : 'Request boost'} for ${person.displayName}`}
                              onClick={() => onTopUp(person, boostMode)}
                              className={cn(
                                'ledger-btn-sm',
                                statusKey === 'blocked' || statusKey === 'downgraded'
                                  ? 'ledger-btn-primary'
                                  : 'ledger-btn-secondary',
                              )}
                            >
                              <Zap className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                              {boostMode === 'emergency' ? 'Boost today' : 'Request boost'}
                            </button>
                          ) : null}
                          {editable ? (
                            <button
                              type="button"
                              data-testid={`btn-edit-user-cap-${person.userId}`}
                              aria-label={`Edit cap for ${person.displayName}`}
                              onClick={() => onEditCap(person)}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              Edit cap
                            </button>
                          ) : null}
                          <MenuButton
                            icon
                            label={`Actions for ${person.displayName}`}
                            items={buildRowMenu(person)}
                            testId={`btn-budget-user-menu-${person.userId}`}
                          />
                        </div>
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
