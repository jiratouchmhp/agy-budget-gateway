import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  resolvePersonBudgetStatus,
  type BlockCategory,
  type BudgetStatus,
  type EnforcementScope,
  type LiveCapPoolEntry,
  type LiveCapStatusCounts,
  type LiveCapStatusResponse,
  type LiveCapUserEntry,
  type ScopeType,
} from '@agy/shared';
import {
  ArrowDownRight,
  Ban,
  Building2,
  CircleCheck,
  HandCoins,
  Landmark,
  RefreshCw,
  ShieldX,
  SlidersHorizontal,
  Timer,
  TriangleAlert,
  Users,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { getLiveCapStatus } from '../../api/budgetLimits';
import { cn } from '../../utils/cn';
import { formatUsdSubtitle, pluralize } from '../../utils/format';
import { CapMeter } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { Face } from '../ui/Face';
import { KpiTabs, type KpiItem } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import type { Tone } from '../ui/tones';
import { formatMoney, formatPercentWhole } from '../viz';
import { formatCapMoney } from './budgetsUtils';

export type ActiveCapsTab = 'blocked' | 'downgraded' | 'near_cap' | 'all';

export type LiveCapUserWithScope = LiveCapUserEntry & {
  limitingScopeName?: string | null;
  limitingScopePct?: number | null;
  personalUtilizationPct?: number | null;
  personalStatus?: BudgetStatus;
};

export type LiveCapSharedPoolEntry = LiveCapPoolEntry & {
  memberCount?: number;
};

export type LiveCapStatusCountsWithPools = LiveCapStatusCounts & {
  personalNearCapCount?: number;
  personalDowngradedCount?: number;
  personalAtCapCount?: number;
  sharedPoolsNearCapCount?: number;
  sharedPoolsDowngradedCount?: number;
  sharedPoolsAtCapCount?: number;
};

export type LiveCapStatusData = Omit<LiveCapStatusResponse, 'counts' | 'users'> & {
  counts: LiveCapStatusCountsWithPools;
  users: LiveCapUserWithScope[];
  sharedPools?: LiveCapSharedPoolEntry[];
};

export interface ActiveCapsMonitorCardProps {
  scopeType?: 'org' | 'bu' | 'team';
  scopeId?: string;
  version?: number;
  canEditMemberCaps: boolean;
  canManageOrgAndBus: boolean;
  canManageTeamInBu: (buId: string) => boolean;
  canIssueEmergencyTopUp: boolean;
  isOrgAdmin: boolean;
  isBuAdmin: boolean;
  isTeamManager: boolean;
  currentUserId: string | null;
  currentTeamId?: string | null;
  onBoostUser: (user: LiveCapUserEntry, mode: 'emergency' | 'request') => void;
  onEditUserCap: (user: LiveCapUserEntry) => void;
  onBoostPool: (pool: LiveCapPoolEntry, mode: 'emergency' | 'request') => void;
  onEditPoolCap: (pool: LiveCapPoolEntry) => void;
  onReviewRequests: () => void;
  /** Optional pre-loaded live snapshot (used in tests). */
  initialData?: LiveCapStatusData | null;
}

type UnifiedConstrainedRow =
  | { kind: 'user'; status: BudgetStatus; sortUtil: number; user: LiveCapUserWithScope }
  | { kind: 'pool'; status: BudgetStatus; sortUtil: number; pool: LiveCapSharedPoolEntry };

const STATUS_RANK: Record<BudgetStatus, number> = {
  blocked: 3,
  downgraded: 2,
  alert: 1,
  healthy: 0,
};

function poolScopeIcon(scopeType: LiveCapPoolEntry['scopeType']): LucideIcon {
  if (scopeType === 'org') return Landmark;
  if (scopeType === 'bu') return Building2;
  return Users;
}

function poolScopeNoun(scopeType: LiveCapPoolEntry['scopeType']): string {
  if (scopeType === 'org') return 'Organization pool';
  if (scopeType === 'bu') return 'Business unit pool';
  return 'Team pool';
}

function reasonChipLook(
  category: BlockCategory | null | undefined,
  status: BudgetStatus,
): { tone: Tone; icon: LucideIcon } {
  if (category === 'rate_limit') return { tone: 'warn', icon: Timer };
  if (category === 'guardrail') return { tone: 'bad', icon: ShieldX };
  if (category === 'model_policy' || category === 'tool_policy') return { tone: 'warn', icon: Ban };
  if (status === 'blocked') return { tone: 'bad', icon: Ban };
  if (status === 'downgraded') return { tone: 'hot', icon: ArrowDownRight };
  if (status === 'alert') return { tone: 'warn', icon: TriangleAlert };
  return { tone: 'plain', icon: TriangleAlert };
}

function isSharedLimitingScope(
  scope: EnforcementScope | null | undefined,
): scope is 'team_monthly' | 'bu_monthly' | 'org_monthly' {
  return scope === 'team_monthly' || scope === 'bu_monthly' || scope === 'org_monthly';
}

function sharedScopeToPoolType(
  scope: 'team_monthly' | 'bu_monthly' | 'org_monthly',
): LiveCapPoolEntry['scopeType'] {
  if (scope === 'org_monthly') return 'org';
  if (scope === 'bu_monthly') return 'bu';
  return 'team';
}

function getPersonalStatus(user: LiveCapUserWithScope): BudgetStatus {
  return user.personalStatus ?? user.status;
}

function resolveUserSharedPoolPct(
  user: LiveCapUserWithScope,
  poolPctByKey?: ReadonlyMap<string, number>,
): number | null {
  if (typeof user.limitingScopePct === 'number' && Number.isFinite(user.limitingScopePct)) {
    return user.limitingScopePct;
  }
  if (!poolPctByKey || !isSharedLimitingScope(user.limitingScope)) return null;
  if (user.limitingScope === 'team_monthly') {
    return poolPctByKey.get(`team:${user.teamId}`) ?? null;
  }
  if (user.limitingScope === 'bu_monthly') {
    return poolPctByKey.get(`bu:${user.buId}`) ?? null;
  }
  return poolPctByKey.get('org') ?? null;
}

function buildPoolPctMap(
  data: LiveCapStatusData,
  constrainedPools: readonly LiveCapSharedPoolEntry[],
): Map<string, number> {
  const map = new Map<string, number>();
  const add = (pool: LiveCapPoolEntry) => {
    if (!Number.isFinite(pool.utilizationPct)) return;
    map.set(`${pool.scopeType}:${pool.scopeId}`, pool.utilizationPct);
    if (pool.scopeType === 'org' && !map.has('org')) {
      map.set('org', pool.utilizationPct);
    }
  };
  for (const pool of constrainedPools) add(pool);
  for (const pool of data.pools) {
    if (!map.has(`${pool.scopeType}:${pool.scopeId}`)) add(pool);
  }
  return map;
}

export function describeUserReason(
  user: LiveCapUserWithScope,
  poolPctByKey?: ReadonlyMap<string, number>,
): { label: string; tone: Tone; icon: LucideIcon } {
  if (
    user.lastBlockReason &&
    (!isSharedLimitingScope(user.limitingScope) ||
      (user.lastBlockCategory && user.lastBlockCategory !== 'budget'))
  ) {
    const look = reasonChipLook(user.lastBlockCategory, user.effectiveStatus);
    return { label: user.lastBlockReason, ...look };
  }
  if (isSharedLimitingScope(user.limitingScope) && user.effectiveStatus !== 'healthy') {
    const noun = poolScopeNoun(sharedScopeToPoolType(user.limitingScope));
    const pct = resolveUserSharedPoolPct(user, poolPctByKey);
    const look = reasonChipLook(user.lastBlockCategory, user.effectiveStatus);
    if (pct !== null) {
      return { label: `${noun} at ${formatPercentWhole(pct)}`, ...look };
    }
    if (user.lastBlockReason) {
      return { label: user.lastBlockReason, ...look };
    }
    if (user.effectiveStatus === 'blocked') {
      return { label: `${noun} reached`, tone: 'bad', icon: Ban };
    }
    if (user.effectiveStatus === 'downgraded') {
      return { label: `${noun} in fallback`, tone: 'hot', icon: ArrowDownRight };
    }
    return { label: `${noun} near cap`, tone: 'warn', icon: TriangleAlert };
  }
  if (user.lastBlockReason) {
    const look = reasonChipLook(user.lastBlockCategory, user.effectiveStatus);
    return { label: user.lastBlockReason, ...look };
  }
  if (user.effectiveStatus === 'blocked') {
    return {
      label: user.limitingScope === 'user_monthly' ? 'Monthly cap reached' : 'Daily cap reached',
      tone: 'bad',
      icon: Ban,
    };
  }
  if (user.effectiveStatus === 'downgraded') {
    return { label: 'Downgraded to fallback', tone: 'hot', icon: ArrowDownRight };
  }
  if (user.effectiveStatus === 'alert') {
    return {
      label: user.limitingScope === 'user_monthly' ? 'Near monthly allowance' : 'Near daily allowance',
      tone: 'warn',
      icon: TriangleAlert,
    };
  }
  return { label: 'Recent block (24h)', tone: 'warn', icon: TriangleAlert };
}

function describePoolReason(pool: LiveCapPoolEntry): { label: string; tone: Tone; icon: LucideIcon } {
  if (pool.status === 'blocked') {
    return { label: `${poolScopeNoun(pool.scopeType)} reached`, tone: 'bad', icon: Ban };
  }
  if (pool.status === 'downgraded') {
    return { label: 'Downgraded to fallback', tone: 'hot', icon: ArrowDownRight };
  }
  return { label: 'Near monthly pool cap', tone: 'warn', icon: TriangleAlert };
}

export function resolveConstrainedPools(data: LiveCapStatusData): LiveCapSharedPoolEntry[] {
  const byKey = new Map<string, LiveCapSharedPoolEntry>();
  const addPool = (pool: LiveCapSharedPoolEntry) => {
    if (pool.status === 'healthy') return;
    const key = `${pool.scopeType}:${pool.scopeId}`;
    const existing = byKey.get(key);
    if (!existing || STATUS_RANK[pool.status] > STATUS_RANK[existing.status]) {
      byKey.set(key, {
        ...pool,
        memberCount: pool.memberCount ?? pool.affectedUserCount,
      });
    }
  };

  if (Array.isArray(data.sharedPools)) {
    for (const pool of data.sharedPools) addPool(pool);
    return Array.from(byKey.values());
  }

  for (const pool of data.pools) addPool(pool);

  // Fallback for legacy payloads that omit a constrained shared pool entry while referencing it on users.
  const grouped = new Map<
    string,
    {
      scopeType: LiveCapPoolEntry['scopeType'];
      scopeId: string;
      scopeName: string;
      parentName: string | null;
      status: BudgetStatus;
      utilizationPct: number;
      userIds: Set<string>;
    }
  >();
  for (const user of data.users) {
    if (user.effectiveStatus === 'healthy' || !isSharedLimitingScope(user.limitingScope)) continue;
    const scopeType = sharedScopeToPoolType(user.limitingScope);
    const scopeId = scopeType === 'team' ? user.teamId : scopeType === 'bu' ? user.buId : 'org';
    const key = `${scopeType}:${scopeId}`;
    if (byKey.has(key)) continue;
    if (scopeType === 'org' && Array.from(byKey.values()).some((p) => p.scopeType === 'org')) {
      continue;
    }
    const pct =
      typeof user.limitingScopePct === 'number' && Number.isFinite(user.limitingScopePct)
        ? user.limitingScopePct
        : 0;
    const existing = grouped.get(key);
    if (existing) {
      existing.userIds.add(user.userId);
      if (STATUS_RANK[user.effectiveStatus] > STATUS_RANK[existing.status]) {
        existing.status = user.effectiveStatus;
      }
      if (pct > existing.utilizationPct) existing.utilizationPct = pct;
    } else {
      grouped.set(key, {
        scopeType,
        scopeId,
        scopeName:
          user.limitingScopeName ??
          (scopeType === 'team'
            ? user.teamName
            : scopeType === 'bu'
              ? user.buName
              : 'Organization'),
        parentName: scopeType === 'team' ? user.buName : null,
        status: user.effectiveStatus,
        utilizationPct: pct,
        userIds: new Set([user.userId]),
      });
    }
  }
  for (const [key, entry] of grouped) {
    byKey.set(key, {
      scopeType: entry.scopeType,
      scopeId: entry.scopeId,
      scopeName: entry.scopeName,
      parentName: entry.parentName,
      status: entry.status,
      monthlySpendUsd: 0,
      inflightUsd: 0,
      effectiveLimitUsd: 0,
      monthlyUncapped: false,
      utilizationPct: entry.utilizationPct,
      activeTopupUsd: 0,
      topupExpiresAt: null,
      affectedUserCount: entry.userIds.size,
      memberCount: entry.userIds.size,
      pendingRequestId: null,
      pendingRequestedUsd: null,
    });
  }
  return Array.from(byKey.values());
}

export function computeCapBucketCounts(
  data: LiveCapStatusData,
  constrainedPools: readonly LiveCapSharedPoolEntry[] = resolveConstrainedPools(data),
) {
  const blockedPoolsList = constrainedPools.filter((p) => p.status === 'blocked');
  const downgradedPoolsList = constrainedPools.filter((p) => p.status === 'downgraded');
  const nearPoolsList = constrainedPools.filter((p) => p.status === 'alert');

  const blockedPools =
    typeof data.counts.sharedPoolsAtCapCount === 'number'
      ? Math.max(0, data.counts.sharedPoolsAtCapCount)
      : blockedPoolsList.length;
  const downgradedPools =
    typeof data.counts.sharedPoolsDowngradedCount === 'number'
      ? Math.max(0, data.counts.sharedPoolsDowngradedCount)
      : downgradedPoolsList.length;
  const nearPools =
    typeof data.counts.sharedPoolsNearCapCount === 'number'
      ? Math.max(0, data.counts.sharedPoolsNearCapCount)
      : nearPoolsList.length;

  const resolvePersonalCount = (
    serverPersonal: number | undefined,
    legacyTotal: number,
    target: 'blocked' | 'downgraded' | 'alert',
  ): number => {
    if (typeof serverPersonal === 'number' && Number.isFinite(serverPersonal)) {
      return Math.max(0, serverPersonal);
    }
    const hasSharedOnlyUsers = data.users.some(
      (u) =>
        u.effectiveStatus === target &&
        getPersonalStatus(u) !== target &&
        isSharedLimitingScope(u.limitingScope),
    );
    if (hasSharedOnlyUsers) {
      return data.users.filter((u) => getPersonalStatus(u) === target).length;
    }
    return Math.max(0, legacyTotal);
  };

  const blockedPeople = resolvePersonalCount(
    data.counts.personalAtCapCount,
    data.counts.blockedUsers,
    'blocked',
  );
  const downgradedPeople = resolvePersonalCount(
    data.counts.personalDowngradedCount,
    data.counts.downgradedUsers,
    'downgraded',
  );
  const nearPeople = resolvePersonalCount(
    data.counts.personalNearCapCount,
    data.counts.nearCapUsers,
    'alert',
  );
  const recentOnlyBlocks = data.users.filter(
    (u) =>
      resolvePersonBudgetStatus(u.effectiveStatus, getPersonalStatus(u)) === 'healthy' &&
      Boolean(u.lastBlockReason),
  ).length;

  return {
    blocked: blockedPeople + blockedPools,
    downgraded: downgradedPeople + downgradedPools,
    nearCap: nearPeople + nearPools,
    blockedPeople,
    downgradedPeople,
    nearPeople,
    blockedPools,
    downgradedPools,
    nearPools,
    singleBlockedPoolScope:
      blockedPools === 1 && blockedPoolsList.length === 1 ? blockedPoolsList[0].scopeType : undefined,
    singleDowngradedPoolScope:
      downgradedPools === 1 && downgradedPoolsList.length === 1
        ? downgradedPoolsList[0].scopeType
        : undefined,
    singleNearPoolScope:
      nearPools === 1 && nearPoolsList.length === 1 ? nearPoolsList[0].scopeType : undefined,
    pending: data.counts.pendingRequests,
    recentOnlyBlocks,
  };
}

function formatBucketBreakdown(
  people: number,
  pools: number,
  singlePoolScope?: LiveCapPoolEntry['scopeType'],
): string {
  if (people > 0 && pools > 0) {
    return `${pluralize(people, 'person', 'people')}, ${pluralize(pools, 'pool')}`;
  }
  if (pools > 0) {
    if (pools === 1 && singlePoolScope) {
      if (singlePoolScope === 'org') return '1 organization pool';
      if (singlePoolScope === 'bu') return '1 business unit pool';
      return '1 team pool';
    }
    return pluralize(pools, 'shared pool');
  }
  return pluralize(people, 'person', 'people');
}

export function buildConstrainedRows(
  data: LiveCapStatusData,
  constrainedPools: readonly LiveCapSharedPoolEntry[] = resolveConstrainedPools(data),
): UnifiedConstrainedRow[] {
  const rows: UnifiedConstrainedRow[] = [];
  for (const pool of constrainedPools) {
    if (pool.status === 'healthy') continue;
    rows.push({
      kind: 'pool',
      status: pool.status,
      sortUtil: pool.utilizationPct,
      pool,
    });
  }
  for (const user of data.users) {
    const personalStatus = getPersonalStatus(user);
    const displayStatus = resolvePersonBudgetStatus(user.effectiveStatus, personalStatus);
    if (displayStatus === 'healthy' && !user.lastBlockReason) continue;
    const util =
      (typeof user.personalUtilizationPct === 'number' && Number.isFinite(user.personalUtilizationPct)
        ? user.personalUtilizationPct
        : null) ??
      user.dailyUtilizationPct ??
      (user.monthlyUncapped ? 0 : user.monthlyUtilizationPct);
    rows.push({
      kind: 'user',
      status: displayStatus,
      sortUtil: util,
      user,
    });
  }
  rows.sort((a, b) => {
    const sev = STATUS_RANK[b.status] - STATUS_RANK[a.status];
    if (sev !== 0) return sev;
    if (a.kind !== b.kind) return a.kind === 'pool' ? -1 : 1;
    if (b.sortUtil !== a.sortUtil) return b.sortUtil - a.sortUtil;
    const aName = a.kind === 'user' ? a.user.displayName : a.pool.scopeName;
    const bName = b.kind === 'user' ? b.user.displayName : b.pool.scopeName;
    return aName.localeCompare(bName);
  });
  return rows;
}

export function filterConstrainedRows(
  rows: readonly UnifiedConstrainedRow[],
  tab: ActiveCapsTab,
): UnifiedConstrainedRow[] {
  if (tab === 'all') return [...rows];
  if (tab === 'blocked') {
    return rows.filter(
      (r) =>
        r.status === 'blocked' ||
        (r.kind === 'user' && r.status === 'healthy' && Boolean(r.user.lastBlockReason)),
    );
  }
  if (tab === 'downgraded') {
    return rows.filter(
      (r) =>
        r.status === 'downgraded' ||
        (r.kind === 'user' && getPersonalStatus(r.user) === 'downgraded'),
    );
  }
  return rows.filter(
    (r) => r.status === 'alert' || (r.kind === 'user' && getPersonalStatus(r.user) === 'alert'),
  );
}

function updatedClock(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Live cap monitor rendered at the top of Budgets -> Pools & allowances.
 * Surfaces blocked, auto-downgraded, and near-cap users and pools right away with 1-click boost/edit actions.
 */
export function ActiveCapsMonitorCard({
  scopeType,
  scopeId,
  version = 0,
  canEditMemberCaps,
  canManageOrgAndBus,
  canManageTeamInBu,
  canIssueEmergencyTopUp,
  isOrgAdmin,
  isBuAdmin,
  isTeamManager,
  currentUserId,
  currentTeamId = null,
  onBoostUser,
  onEditUserCap,
  onBoostPool,
  onEditPoolCap,
  onReviewRequests,
  initialData = null,
}: ActiveCapsMonitorCardProps) {
  const [data, setData] = useState<LiveCapStatusData | null>(initialData);
  const [loading, setLoading] = useState(initialData === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTab, setSelectedTab] = useState<ActiveCapsTab | null>(null);
  const [manualTick, setManualTick] = useState(0);

  const load = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setLoading((prev) => prev || data === null);
      else setRefreshing(true);
      setError(null);
      try {
        const next = await getLiveCapStatus(
          { scopeType: scopeType as ScopeType | undefined, scopeId, limit: 100 },
          signal,
        );
        if (!signal?.aborted) setData(next);
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : 'Could not load live cap status.');
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeType, scopeId],
  );

  useEffect(() => {
    if (initialData !== null && version === 0 && manualTick === 0) return;
    const ctrl = new AbortController();
    void load(ctrl.signal, data !== null);
    return () => ctrl.abort();
  }, [initialData, version, manualTick, load]);

  const constrainedPools = useMemo(() => (data ? resolveConstrainedPools(data) : []), [data]);
  const poolPctByKey = useMemo(
    () => (data ? buildPoolPctMap(data, constrainedPools) : new Map<string, number>()),
    [data, constrainedPools],
  );
  const allRows = useMemo(
    () => (data ? buildConstrainedRows(data, constrainedPools) : []),
    [data, constrainedPools],
  );

  const bucketCounts = useMemo(() => {
    if (!data) {
      return {
        blocked: 0,
        downgraded: 0,
        nearCap: 0,
        blockedPeople: 0,
        downgradedPeople: 0,
        nearPeople: 0,
        blockedPools: 0,
        downgradedPools: 0,
        nearPools: 0,
        singleBlockedPoolScope: undefined,
        singleDowngradedPoolScope: undefined,
        singleNearPoolScope: undefined,
        pending: 0,
        recentOnlyBlocks: 0,
      };
    }
    return computeCapBucketCounts(data, constrainedPools);
  }, [data, constrainedPools]);

  const defaultTab: ActiveCapsTab = useMemo(() => {
    if (bucketCounts.blocked > 0 || bucketCounts.recentOnlyBlocks > 0) return 'blocked';
    if (bucketCounts.downgraded > 0) return 'downgraded';
    if (bucketCounts.nearCap > 0) return 'near_cap';
    return 'blocked';
  }, [bucketCounts]);

  const activeTab: ActiveCapsTab = selectedTab ?? defaultTab;
  const visibleRows = useMemo(
    () => filterConstrainedRows(allRows, activeTab),
    [allRows, activeTab],
  );

  const kpiItems = useMemo<KpiItem[]>(() => {
    const blockedTotal = bucketCounts.blocked;
    return [
      {
        id: 'blocked',
        icon: Ban,
        label: 'Blocked now',
        value: blockedTotal,
        format: (n) => Math.round(n).toLocaleString('en-US'),
        chip:
          blockedTotal > 0
            ? {
                text: formatBucketBreakdown(
                  bucketCounts.blockedPeople,
                  bucketCounts.blockedPools,
                  bucketCounts.singleBlockedPoolScope,
                ),
                shortText: 'Blocked',
                tone: 'bad',
                icon: Ban,
              }
            : bucketCounts.recentOnlyBlocks > 0
              ? {
                  text: `${bucketCounts.recentOnlyBlocks} recent block${bucketCounts.recentOnlyBlocks === 1 ? '' : 's'}`,
                  shortText: 'Recent',
                  tone: 'warn',
                }
              : { text: 'None blocked', shortText: 'Clear', tone: 'good', icon: CircleCheck },
      },
      {
        id: 'downgraded',
        icon: ArrowDownRight,
        label: 'Auto-downgraded',
        value: bucketCounts.downgraded,
        format: (n) => Math.round(n).toLocaleString('en-US'),
        chip:
          bucketCounts.downgraded > 0
            ? {
                text: formatBucketBreakdown(
                  bucketCounts.downgradedPeople,
                  bucketCounts.downgradedPools,
                  bucketCounts.singleDowngradedPoolScope,
                ),
                shortText: 'Fallback',
                tone: 'hot',
                icon: ArrowDownRight,
              }
            : { text: 'Full tier', shortText: 'Full tier', tone: 'plain' },
      },
      {
        id: 'near_cap',
        icon: TriangleAlert,
        label: 'Near cap (≥70%)',
        value: bucketCounts.nearCap,
        format: (n) => Math.round(n).toLocaleString('en-US'),
        chip:
          bucketCounts.nearCap > 0
            ? {
                text: formatBucketBreakdown(
                  bucketCounts.nearPeople,
                  bucketCounts.nearPools,
                  bucketCounts.singleNearPoolScope,
                ),
                shortText: 'Watch',
                tone: 'warn',
                icon: TriangleAlert,
              }
            : { text: 'Healthy headroom', shortText: 'Healthy', tone: 'plain' },
      },
      {
        id: 'pending',
        icon: HandCoins,
        label: 'Pending approvals',
        value: bucketCounts.pending,
        format: (n) => Math.round(n).toLocaleString('en-US'),
        chip:
          bucketCounts.pending > 0
            ? { text: 'Review requests', shortText: 'Review', tone: 'blue', icon: HandCoins }
            : { text: 'Queue clear', shortText: 'Clear', tone: 'plain' },
      },
    ];
  }, [bucketCounts]);

  const canBoostUserRow = (user: LiveCapUserEntry): 'emergency' | 'request' | null => {
    const isSelfNonOrgAdmin = Boolean(!isOrgAdmin && currentUserId && user.userId === currentUserId);
    if (isBuAdmin && user.role === 'org_admin') return null;
    if (isTeamManager && (user.role === 'org_admin' || user.role === 'bu_admin')) return null;
    const managerTeamId = isTeamManager ? (currentTeamId ?? (scopeType === 'team' ? scopeId : null)) : null;
    if (isTeamManager && managerTeamId && user.teamId && user.teamId !== managerTeamId) return null;
    if (canIssueEmergencyTopUp && !isSelfNonOrgAdmin) return 'emergency';
    if (isTeamManager || (isBuAdmin && isSelfNonOrgAdmin)) return 'request';
    return null;
  };

  const canEditUserRow = (user: LiveCapUserEntry): boolean => {
    if (!canEditMemberCaps) return false;
    if (!isOrgAdmin && currentUserId && user.userId === currentUserId) return false;
    if (isBuAdmin && user.role === 'org_admin') return false;
    if (isTeamManager && (user.role === 'org_admin' || user.role === 'bu_admin')) return false;
    return true;
  };

  const canBoostPoolRow = (pool: LiveCapPoolEntry): 'emergency' | 'request' | null => {
    if (pool.scopeType === 'org') {
      return isOrgAdmin && canIssueEmergencyTopUp ? 'emergency' : null;
    }
    if (pool.scopeType === 'bu') {
      if (isOrgAdmin && canIssueEmergencyTopUp) return 'emergency';
      if (isBuAdmin) return 'request';
      return null;
    }
    if (isOrgAdmin || isBuAdmin) return canIssueEmergencyTopUp ? 'emergency' : null;
    if (isTeamManager) return 'request';
    return null;
  };

  const canEditPoolRow = (pool: LiveCapPoolEntry): boolean => {
    if (pool.scopeType === 'org' || pool.scopeType === 'bu') return canManageOrgAndBus;
    return isOrgAdmin || isBuAdmin || canManageTeamInBu(pool.scopeId);
  };

  const handleKpiChange = (id: string) => {
    if (id === 'pending') {
      onReviewRequests();
      return;
    }
    const next = id as Exclude<ActiveCapsTab, 'all'>;
    setSelectedTab((prev) => (prev === next ? 'all' : next));
  };

  const hasAnyConstrained = allRows.length > 0;
  const nonZeroBucketCount =
    (bucketCounts.blocked > 0 || bucketCounts.recentOnlyBlocks > 0 ? 1 : 0) +
    (bucketCounts.downgraded > 0 ? 1 : 0) +
    (bucketCounts.nearCap > 0 ? 1 : 0);

  return (
    <Card
      flush
      span={12}
      label="Live budget cap status"
      testId="active-caps-monitor-card"
    >
      {error && !data ? (
        <div className="p-4">
          <LoadError what="Live cap status" detail={error} onRetry={() => setManualTick((t) => t + 1)} />
        </div>
      ) : loading && !data ? (
        <div className="space-y-3 p-4" aria-busy="true">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
            <Skeleton className="h-[88px] rounded-xl" />
          </div>
          <Skeleton className="h-12 w-full rounded-xl" />
        </div>
      ) : data ? (
        <div>
          <KpiTabs
            label="Live cap status summary"
            items={kpiItems}
            active={activeTab === 'all' ? defaultTab : activeTab}
            onChange={handleKpiChange}
          />

          {!hasAnyConstrained ? (
            <div
              data-testid="active-caps-healthy-strip"
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
            >
              <div className="flex min-w-0 items-center gap-3">
                <IconTile icon={CircleCheck} tone="good" size="sm" />
                <p className="min-w-0 text-small text-ink">
                  <strong className="font-semibold">All clear right now.</strong>{' '}
                  <span className="text-mid">
                    All {pluralize(data.counts.totalActiveUsers, 'active developer', 'active developers')} are within
                    their daily allowances and all monthly pools are healthy.
                  </span>
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {data.counts.pendingRequests > 0 ? (
                  <button
                    type="button"
                    data-testid="active-caps-review-pending-btn"
                    onClick={onReviewRequests}
                    className="ledger-btn-primary ledger-btn-sm"
                  >
                    Review {pluralize(data.counts.pendingRequests, 'request')}
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="active-caps-refresh-btn"
                  onClick={() => setManualTick((t) => t + 1)}
                  disabled={refreshing}
                  className="ledger-btn-secondary ledger-btn-sm"
                  title={`Updated ${updatedClock(data.updatedAt)}`}
                >
                  <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
                  Live · {updatedClock(data.updatedAt)}
                </button>
              </div>
            </div>
          ) : (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-paper/60 px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-small font-semibold text-ink">
                    {activeTab === 'all'
                      ? `All constrained people & pools (${allRows.length})`
                      : activeTab === 'blocked'
                        ? `Blocked now & recent blocks (${visibleRows.length})`
                        : activeTab === 'downgraded'
                          ? `Auto-downgraded (${visibleRows.length})`
                          : `Near cap ≥70% (${visibleRows.length})`}
                  </span>
                  {nonZeroBucketCount > 1 && activeTab !== 'all' ? (
                    <button
                      type="button"
                      data-testid="active-caps-show-all-btn"
                      onClick={() => setSelectedTab('all')}
                      className="text-caption font-medium text-plot underline-offset-2 hover:underline"
                    >
                      Show all constrained ({allRows.length})
                    </button>
                  ) : null}
                </div>
                <button
                  type="button"
                  data-testid="active-caps-refresh-btn"
                  onClick={() => setManualTick((t) => t + 1)}
                  disabled={refreshing}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-caption font-medium text-muted transition-colors hover:bg-well hover:text-ink"
                >
                  <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
                  Live · {updatedClock(data.updatedAt)}
                </button>
              </div>

              {visibleRows.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-small text-mid">
                  <span>No people or pools in this filter right now.</span>
                  <button
                    type="button"
                    onClick={() => setSelectedTab('all')}
                    className="ledger-btn-secondary ledger-btn-sm"
                  >
                    Show all constrained ({allRows.length})
                  </button>
                </div>
              ) : (
                <Table
                  bare
                  label="Constrained people and budget pools"
                  minWidth={720}
                  testId="active-caps-table"
                  className="[&_td]:px-2.5! [&_th]:px-2.5! [&_tr>:first-child]:pl-4! [&_tr>:last-child]:pr-4!"
                >
                  <thead>
                    <tr>
                      <Th>Person / Pool</Th>
                      <Th className="w-[24%] min-w-[190px]">Cap usage</Th>
                      <Th>Status &amp; reason</Th>
                      <Th align="right">Actions</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((entry) => {
                      if (entry.kind === 'pool') {
                        const { pool } = entry;
                        const reason = describePoolReason(pool);
                        const boostMode = canBoostPoolRow(pool);
                        const editable = canEditPoolRow(pool);
                        const Icon = poolScopeIcon(pool.scopeType);
                        return (
                          <tr
                            key={`pool:${pool.scopeType}:${pool.scopeId}`}
                            data-testid={`active-cap-pool-${pool.scopeType}-${pool.scopeId}`}
                          >
                            <td>
                              <div className="flex items-center gap-2.5">
                                <IconTile
                                  icon={Icon}
                                  tone={pool.status === 'blocked' ? 'bad' : pool.status === 'downgraded' ? 'hot' : 'warn'}
                                  size="sm"
                                />
                                <div className="min-w-0">
                                  <p className="truncate font-semibold text-ink">{pool.scopeName}</p>
                                  <p className="truncate text-caption text-muted">
                                    {poolScopeNoun(pool.scopeType)}
                                    {pool.parentName ? ` · ${pool.parentName}` : ''} ·{' '}
                                    {pluralize(pool.memberCount ?? pool.affectedUserCount, 'person', 'people')}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td>
                              <div className="mb-1 flex items-baseline justify-between gap-2 text-caption">
                                <span
                                  className="font-mono-tabular font-semibold text-ink"
                                  title={
                                    pool.monthlySpendUsd > 0 || pool.effectiveLimitUsd > 0
                                      ? formatUsdSubtitle(pool.monthlySpendUsd, 2) ?? undefined
                                      : undefined
                                  }
                                >
                                  {pool.monthlySpendUsd === 0 &&
                                  pool.effectiveLimitUsd === 0 &&
                                  !pool.monthlyUncapped &&
                                  pool.utilizationPct > 0
                                    ? 'Shared pool'
                                    : `${formatMoney(pool.monthlySpendUsd)}${
                                        !pool.monthlyUncapped && pool.effectiveLimitUsd > 0
                                          ? ` / ${formatCapMoney(pool.effectiveLimitUsd)}`
                                          : ''
                                      }`}
                                </span>
                                <span className="font-mono-tabular text-muted">
                                  {pool.monthlyUncapped ? 'Uncapped' : `${formatPercentWhole(pool.utilizationPct)} · month`}
                                </span>
                              </div>
                              <CapMeter
                                usedPct={pool.monthlyUncapped ? null : pool.utilizationPct}
                                label={pool.scopeName}
                              />
                            </td>
                            <td>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Chip tone={reason.tone} icon={reason.icon}>
                                  {reason.label}
                                </Chip>
                                {pool.activeTopupUsd > 0 ? (
                                  <span className="text-caption font-medium text-positive">
                                    +{formatCapMoney(pool.activeTopupUsd)} boost
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {pool.pendingRequestId ? (
                                  <button
                                    type="button"
                                    data-testid={`active-cap-review-pool-${pool.scopeId}`}
                                    onClick={onReviewRequests}
                                    className="ledger-btn-primary ledger-btn-sm"
                                  >
                                    Review request
                                  </button>
                                ) : null}
                                {boostMode ? (
                                  <button
                                    type="button"
                                    data-testid={`active-cap-boost-pool-${pool.scopeId}`}
                                    onClick={() => onBoostPool(pool, boostMode)}
                                    className={cn(
                                      'ledger-btn-sm',
                                      !pool.pendingRequestId && pool.status === 'blocked'
                                        ? 'ledger-btn-primary'
                                        : 'ledger-btn-secondary',
                                    )}
                                  >
                                    <Zap className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                                    {boostMode === 'emergency' ? 'Boost pool' : 'Request boost'}
                                  </button>
                                ) : null}
                                {editable ? (
                                  <button
                                    type="button"
                                    data-testid={`active-cap-edit-pool-${pool.scopeId}`}
                                    onClick={() => onEditPoolCap(pool)}
                                    className="ledger-btn-secondary ledger-btn-sm"
                                  >
                                    <SlidersHorizontal className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                                    Edit cap
                                  </button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      }

                      const { user } = entry;
                      const reason = describeUserReason(user, poolPctByKey);
                      const sharedOnlyConstraint =
                        isSharedLimitingScope(user.limitingScope) && getPersonalStatus(user) === 'healthy';
                      const boostMode = canBoostUserRow(user);
                      const editable = canEditUserRow(user);
                      const hasDailyCap = user.dailyLimitUsd !== null && user.dailyLimitUsd !== undefined;
                      const todayTotal = user.dailySpendUsd + user.dailyInflightUsd;
                      const meterPct = hasDailyCap
                        ? user.dailyLimitUsd! <= 0
                          ? 100
                          : Math.max(user.dailyUtilizationPct ?? 0, (100 * todayTotal) / user.dailyLimitUsd!)
                        : user.monthlyUncapped
                          ? null
                          : user.monthlyUtilizationPct;

                      return (
                        <tr
                          key={`user:${user.userId}`}
                          data-testid={`active-cap-user-${user.userId}`}
                        >
                          <td>
                            <div className="flex items-center gap-2.5">
                              <Face name={user.displayName} />
                              <div className="min-w-0">
                                <p className="max-w-[200px] truncate font-semibold text-ink" title={user.displayName}>
                                  {user.displayName}
                                </p>
                                <p
                                  className="max-w-[220px] truncate text-caption text-muted"
                                  title={`${user.teamName} · ${user.buName}`}
                                >
                                  {user.teamName} · {user.buName}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td>
                            <div className="mb-1 flex items-baseline justify-between gap-2 text-caption">
                              <span
                                className="font-mono-tabular font-semibold text-ink"
                                title={
                                  user.dailyInflightUsd > 0
                                    ? `${formatMoney(user.dailySpendUsd)} settled + ${formatMoney(user.dailyInflightUsd)} in progress`
                                    : formatUsdSubtitle(user.dailySpendUsd, 2) ?? undefined
                                }
                              >
                                {hasDailyCap
                                  ? `${formatMoney(todayTotal)} / ${formatCapMoney(user.dailyLimitUsd)} today`
                                  : `${formatMoney(user.dailySpendUsd)} today`}
                              </span>
                              <span className="font-mono-tabular text-muted">
                                {meterPct !== null ? formatPercentWhole(meterPct) : 'No daily cap'}
                              </span>
                            </div>
                            <CapMeter usedPct={meterPct} label={user.displayName} />
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 text-caption text-muted">
                              <span className="font-mono-tabular">
                                Month: {formatMoney(user.monthlySpendUsd)}
                              </span>
                              {user.activeTopupUsd > 0 ? (
                                <span className="font-mono-tabular font-medium text-positive">
                                  +{formatCapMoney(user.activeTopupUsd)}/d boost
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Chip tone={reason.tone} icon={reason.icon}>
                                {reason.label}
                              </Chip>
                              {user.pendingRequestedUsd ? (
                                <Chip tone="blue" icon={HandCoins}>
                                  Asked +{formatCapMoney(user.pendingRequestedUsd)}
                                </Chip>
                              ) : null}
                            </div>
                          </td>
                          <td className="text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {user.pendingRequestId ? (
                                <button
                                  type="button"
                                  data-testid={`active-cap-review-user-${user.userId}`}
                                  onClick={onReviewRequests}
                                  className="ledger-btn-primary ledger-btn-sm"
                                >
                                  Review request
                                </button>
                              ) : null}
                              {boostMode ? (
                                <button
                                  type="button"
                                  data-testid={`active-cap-boost-user-${user.userId}`}
                                  onClick={() => onBoostUser(user, boostMode)}
                                  className={cn(
                                    'ledger-btn-sm',
                                    !user.pendingRequestId &&
                                      !sharedOnlyConstraint &&
                                      (user.effectiveStatus === 'blocked' || user.effectiveStatus === 'downgraded')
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
                                  data-testid={`active-cap-edit-user-${user.userId}`}
                                  onClick={() => onEditUserCap(user)}
                                  className="ledger-btn-secondary ledger-btn-sm"
                                >
                                  Edit cap
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              )}
            </div>
          )}
        </div>
      ) : null}
    </Card>
  );
}
