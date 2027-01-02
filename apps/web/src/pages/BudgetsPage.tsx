import { Suspense, lazy, useCallback, useMemo, useRef, useState } from 'react';
import {
  describeFirstCap,
  type BudgetRunwayRow,
  type LiveCapPoolEntry,
  type LiveCapUserEntry,
  type ModelCatalogEntry,
  type ScopeType,
  type TopUpTargetPeriod,
  type UserRole,
} from '@agy/shared';
import { Archive, ArrowRight, Building2, CircleCheck, OctagonX, TriangleAlert, Users, Wallet, type LucideIcon } from 'lucide-react';
import { getModels, getOpsSettings, getPaginatedUsers } from '../api/client';
import { ActiveCapsMonitorCard } from '../components/budgets/ActiveCapsMonitorCard';
import { scopeKey, toCap, useBudgetForecasts, type BudgetNode } from '../components/budgets/budgetForecast';
import { BudgetMapCard, type BudgetRoot } from '../components/budgets/BudgetMapCard';
import { MonthPaceCard } from '../components/budgets/MonthPaceCard';
import { BudgetRunwayCard } from '../components/budgets/BudgetRunwayCard';
import { BudgetTable } from '../components/budgets/BudgetTable';
import { buildAncestorAllowedModels, formatCapMoney, type DirectoryPerson } from '../components/budgets/budgetsUtils';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import { DeveloperDefaultsCard } from '../components/budgets/DeveloperDefaultsCard';
import { RebalanceBudgetDialog } from '../components/budgets/RebalanceBudgetDialog';
import { useBudgetMenus } from '../components/budgets/useBudgetMenus';
import { parseBudgetStatusFilter, useBudgetRows, useBudgetUnits, type BudgetStatusFilter } from '../components/budgets/useBudgetTree';
import { PageErrorBoundary } from '../components/PageState';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';

const AuditRequestsView = lazy(() =>
  import('../components/audit/AuditRequestsView').then((m) => ({ default: m.AuditRequestsView })),
);
const BudgetPoliciesView = lazy(() =>
  import('../components/budgets/BudgetPoliciesView').then((m) => ({ default: m.BudgetPoliciesView })),
);
const BudgetUserCapsView = lazy(() =>
  import('../components/budgets/BudgetUserCapsView').then((m) => ({ default: m.BudgetUserCapsView })),
);
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { Card, Grid, Outlook } from '../components/ui/Card';
import { EmptyArt } from '../components/ui/EmptyArt';
import { Segmented } from '../components/ui/KpiTabs';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { LoadError, Skeleton, ViewTabs, linkClass } from '../components/ui/Page';
import { PageBar } from '../components/ui/PageBar';
import { SearchBox } from '../components/ui/SearchBox';
import type { Tone } from '../components/ui/tones';
import { formatMoney } from '../components/viz';
import { Link, useRoute } from '../router';
import { allowedViews, canOpenPage, resolveActiveView } from '../routes';
import { useSession } from '../session';

const OUTLOOK_ICONS: Partial<Record<Tone, LucideIcon>> = { good: CircleCheck, warn: TriangleAlert, bad: OctagonX };
const RUNWAY_LOOKUP_PAGE_SIZE = 200;
const RUNWAY_LOOKUP_MAX_PAGES = 5;

export function clock(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: timeZone || 'UTC',
    });
  } catch {
    return date.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });
  }
}

export type RunwayRowWithIdentity = BudgetRunwayRow & {
  email?: string | null;
  role?: UserRole | null;
};

/**
 * Looks up a user referenced by a runway row across larger teams without truncating at 50 rows.
 * Prefers an exact email query when supplied by the API, then searches by display name, then pages through the team.
 */
export async function findRunwayUserInDirectory<T extends { userId: string }>(
  row: RunwayRowWithIdentity,
  fetchPage: (params: {
    q?: string;
    teamId?: string;
    page: number;
    pageSize: number;
  }) => Promise<{ items: readonly T[]; total?: number }>,
  isCurrent: () => boolean = () => true,
): Promise<T | null> {
  const email = row.email?.trim();
  const teamId = row.parentId ?? undefined;
  if (email) {
    const byEmail = await fetchPage({ q: email, teamId, page: 1, pageSize: 10 });
    if (!isCurrent()) return null;
    const exact = byEmail.items.find((u) => u.userId === row.scopeId);
    if (exact) return exact;
  }
  const byName = await fetchPage({ q: row.scopeName, teamId, page: 1, pageSize: 50 });
  if (!isCurrent()) return null;
  const fromName = byName.items.find((u) => u.userId === row.scopeId);
  if (fromName) return fromName;

  if (!teamId) return null;
  for (let page = 1; page <= RUNWAY_LOOKUP_MAX_PAGES; page += 1) {
    const teamRes = await fetchPage({ teamId, page, pageSize: RUNWAY_LOOKUP_PAGE_SIZE });
    if (!isCurrent()) return null;
    const match = teamRes.items.find((u) => u.userId === row.scopeId);
    if (match) return match;
    if (
      teamRes.items.length < RUNWAY_LOOKUP_PAGE_SIZE ||
      (typeof teamRes.total === 'number' && page * RUNWAY_LOOKUP_PAGE_SIZE >= teamRes.total)
    ) {
      break;
    }
  }
  return null;
}

function BudgetsTabFallback() {
  return (
    <div className="space-y-[18px]" aria-busy="true" data-testid="budgets-tab-loading">
      <Skeleton className="h-[140px] w-full rounded-2xl" />
      <Skeleton className="h-[360px] w-full rounded-2xl" />
    </div>
  );
}

interface BulkModalState {
  open: boolean;
  selectedUsers: DirectoryPerson[];
  unitId?: string;
  teamId?: string;
  resetToInherited?: boolean;
}

interface BudgetTopUpTarget extends TopUpDrawerTarget {
  dailySpendUsd?: number;
  dailyLimitUsd?: number | null;
  targetPeriod?: TopUpTargetPeriod;
  isOrgAdmin?: boolean;
}

export function BudgetsPage() {
  const { route, navigate, setParams } = useRoute();
  const { access, role, can, userId, email, buId, teamId, tree, treeError, reloadTree, refreshInbox } = useSession();
  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';

  const views = useMemo(() => allowedViews('budgets', access), [access]);
  const effectiveView = resolveActiveView(route, views, 'allocations');

  const query = (route.params.q ?? '').trim();
  const filter = parseBudgetStatusFilter(route.params.status);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);

  const {
    organizations,
    org,
    units,
    activeUnits,
    visibleUnits,
    teams,
    manageableUnits,
    manageableTeams,
    archivedCount,
  } = useBudgetUnits(showArchived, selectedOrgId);

  const [version, setVersion] = useState(0);
  const { forecasts, error: forecastError, retry } = useBudgetForecasts(
    Boolean(org) && effectiveView === 'allocations',
    version,
  );

  // What this person is responsible for. The organization's other units are hidden from unit admins and team managers.
  const root = useMemo<BudgetRoot | null>(() => {
    const team = isTeamManager ? teams.find((t) => t.teamId === teamId) : undefined;
    if (team) return { kind: 'team', node: team };
    const unit = isBuAdmin ? units.find((u) => u.buId === buId) : undefined;
    if (unit) return { kind: 'unit', node: unit };
    return org ? { kind: 'org', node: org, units: activeUnits } : null;
  }, [org, units, activeUnits, teams, isTeamManager, isBuAdmin, teamId, buId]);

  const { rows, showOrgRow, counts, filtered, toggle, canOpenAll, allOpen, toggleAll } = useBudgetRows({
    org: root?.kind === 'org' ? org : null,
    units: visibleUnits,
    hideUnitRows: root?.kind === 'team',
    showArchived,
    query: effectiveView === 'allocations' ? query : '',
    filter: effectiveView === 'allocations' ? filter : 'all',
    forecasts,
  });

  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [topUpTarget, setTopUpTarget] = useState<BudgetTopUpTarget | null>(null);
  const [bulkState, setBulkState] = useState<BulkModalState>({ open: false, selectedUsers: [] });
  const [moveOpen, setMoveOpen] = useState(false);
  const [loadingRunwayScopeId, setLoadingRunwayScopeId] = useState<string | null>(null);
  const runwayLookupSeq = useRef(0);

  // Model catalog refreshes whenever the cap drawer opens so newly verified or disabled models stay in sync.
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const tzLoaded = useRef(false);
  const loadPolicyDetails = useCallback(() => {
    getModels().then(setModels, () => undefined);
    if (!tzLoaded.current && can.canViewSettingsReadOnly) {
      getOpsSettings()
        .then((ops) => {
          tzLoaded.current = true;
          if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
        })
        .catch(() => {
          tzLoaded.current = false;
        });
    }
  }, [can.canViewSettingsReadOnly]);

  const afterChange = useCallback(() => {
    void reloadTree();
    refreshInbox();
    setVersion((v) => v + 1);
  }, [reloadTree, refreshInbox]);

  const { orgMenuItems, buildUnitMenuItems, buildTeamMenuItems, canManageTeamInBu, canManageOrgAndBus } = useBudgetMenus({
    primaryOrg: org,
    setTopUpTarget,
  });

  function editCap(scopeType: ScopeType, scopeId: string, node: BudgetNode, parentLimitUsd: number | null, unitId?: string) {
    loadPolicyDetails();
    const kind = scopeType === 'bu' ? 'unit' : scopeType === 'org' ? 'org' : 'team';
    const forecast = forecasts?.byScope.get(scopeKey(kind, scopeId));
    setPolicyTarget({
      scopeType,
      scopeId,
      scopeName: node.name,
      policy: node.policy,
      monthlySpendUsd: node.monthlySpendUsd,
      activeTopupUsd: node.activeTopupUsd,
      parentLimitUsd,
      buId: unitId,
      ancestorAllowedModels: buildAncestorAllowedModels(org, units, teams, scopeType, unitId),
      trend: forecasts && forecast ? { days: forecasts.days, values: forecast.values, projectedEndUsd: toCap(kind, node, forecasts).projectedEndUsd } : undefined,
    });
  }

  const openPersonPolicy = useCallback(
    (person: {
      userId: string;
      displayName: string;
      buId: string;
      teamId: string;
      policy: BudgetNode['policy'];
      monthlySpendUsd: number;
      dailySpendUsd?: number;
      activeTopupUsd: number;
    }) => {
      loadPolicyDetails();
      const parentTeam = teams.find((t) => t.teamId === person.teamId);
      setPolicyTarget({
        scopeType: 'user',
        scopeId: person.userId,
        scopeName: person.displayName,
        policy: person.policy,
        monthlySpendUsd: person.monthlySpendUsd,
        dailySpendUsd: person.dailySpendUsd ?? 0,
        activeTopupUsd: person.activeTopupUsd,
        parentLimitUsd: parentTeam?.policy.monthlyUncapped ? null : (parentTeam?.effectiveLimitUsd ?? null),
        buId: person.buId,
        teamId: person.teamId,
        ancestorAllowedModels: buildAncestorAllowedModels(org, units, teams, 'user', person.buId, person.teamId),
      });
    },
    [loadPolicyDetails, org, units, teams],
  );

  const handleEditLiveCapUser = useCallback(
    async (entry: LiveCapUserEntry) => {
      const treeUser = units
        .flatMap((u) => u.teams)
        .flatMap((t) => t.users)
        .find((u) => u.userId === entry.userId);
      if (treeUser) {
        openPersonPolicy(treeUser);
        return;
      }
      try {
        const res = await getPaginatedUsers({
          q: entry.email,
          teamId: entry.teamId,
          page: 1,
          pageSize: 10,
        });
        const matched = res.items.find((u) => u.userId === entry.userId);
        if (matched) {
          openPersonPolicy(matched);
          return;
        }
      } catch {
        // Fall through to navigating directly to User caps filtered by email.
      }
      navigate({ page: 'budgets', view: 'users', params: { q: entry.email } });
    },
    [units, openPersonPolicy, navigate],
  );

  const handleEditLiveCapPool = useCallback(
    (pool: LiveCapPoolEntry) => {
      if (pool.scopeType === 'org' && org) {
        editCap('org', org.orgId, org, null);
        return;
      }
      if (pool.scopeType === 'bu') {
        const bu = units.find((u) => u.buId === pool.scopeId);
        if (bu) editCap('bu', bu.buId, bu, org && !org.policy.monthlyUncapped ? org.effectiveLimitUsd : null);
        return;
      }
      if (pool.scopeType === 'team') {
        const bu = units.find((u) => u.teams.some((t) => t.teamId === pool.scopeId));
        const tm = bu?.teams.find((t) => t.teamId === pool.scopeId);
        if (bu && tm) {
          editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [org, units, forecasts],
  );

  const capped = (nodes: readonly BudgetNode[]) => nodes.filter((n) => n.active && !n.policy.monthlyUncapped && n.effectiveLimitUsd > 0).length;
  const canMove = isOrgAdmin && (capped(teams) >= 2 || capped(activeUnits) >= 2);
  const canOpenOrganization = canOpenPage('organization', access);

  const moreItems: MenuItem[] = [];
  if (archivedCount > 0) {
    moreItems.push({
      id: 'toggle-archived',
      label: showArchived ? 'Hide archived business units and teams' : `Show archived (${archivedCount})`,
      icon: Archive,
      onSelect: () => setShowArchived((v) => !v),
    });
  }

  const outlook = useMemo(() => {
    if (!org || !root || (!forecasts && !forecastError)) return null;
    if (root.kind === 'team') return describeFirstCap([toCap('team', root.node, forecasts)]);
    if (root.kind === 'unit') {
      return describeFirstCap([
        toCap('unit', root.node, forecasts),
        ...root.node.teams.filter((t) => t.active).map((t) => toCap('team', t, forecasts)),
      ]);
    }
    return describeFirstCap([
      toCap('org', org, forecasts),
      ...activeUnits.flatMap((u) => [toCap('unit', u, forecasts), ...u.teams.filter((t) => t.active).map((t) => toCap('team', t, forecasts))]),
    ]);
  }, [org, root, activeUnits, forecasts, forecastError]);

  const rootCap = root && !root.node.policy.monthlyUncapped ? root.node.effectiveLimitUsd : null;

  const orgCap = org && !org.policy.monthlyUncapped ? org.effectiveLimitUsd : null;
  const unitCaps = activeUnits.reduce((sum, u) => sum + (u.policy.monthlyUncapped ? 0 : u.effectiveLimitUsd), 0);
  const overBy = root?.kind === 'org' && orgCap !== null && orgCap > 0 ? Math.max(0, unitCaps - orgCap) : 0;

  const canInteractWithRunway = isOrgAdmin || isBuAdmin || isTeamManager;
  const runwayRootScope = useMemo<{ scopeType: 'org' | 'bu' | 'team'; scopeId: string } | null>(() => {
    if (!root) return null;
    if (root.kind === 'org') return { scopeType: 'org', scopeId: root.node.orgId };
    if (root.kind === 'unit') return { scopeType: 'bu', scopeId: root.node.buId };
    return { scopeType: 'team', scopeId: root.node.teamId };
  }, [root]);

  const handleSelectRunwayRow = useCallback(
    async (row: BudgetRunwayRow) => {
      if (!canInteractWithRunway) return;

      if (row.scopeType === 'bu') {
        const bu = units.find((u) => u.buId === row.scopeId);
        if (!bu) return;
        if (canManageOrgAndBus) {
          editCap('bu', bu.buId, bu, orgCap);
          return;
        }
        if (isBuAdmin && (!buId || bu.buId === buId)) {
          setTopUpTarget({
            mode: 'request',
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: bu.policy.monthlyUncapped,
            activeTopupUsd: bu.activeTopupUsd,
            status: bu.status,
          });
        }
        return;
      }

      if (row.scopeType === 'team') {
        const bu = units.find((u) => u.teams.some((t) => t.teamId === row.scopeId));
        const tm = bu?.teams.find((t) => t.teamId === row.scopeId);
        if (!bu || !tm) return;
        if (canManageTeamInBu(tm.buId)) {
          editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId);
          return;
        }
        if (isTeamManager && tm.teamId === teamId) {
          setTopUpTarget({
            mode: 'request',
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: tm.monthlySpendUsd,
            effectiveLimitUsd: tm.effectiveLimitUsd,
            monthlyUncapped: tm.policy.monthlyUncapped,
            activeTopupUsd: tm.activeTopupUsd,
            status: tm.status,
          });
        }
        return;
      }

      if (row.scopeType === 'user') {
        const seq = ++runwayLookupSeq.current;
        const isSelfNonOrgAdmin = Boolean(userId && row.scopeId === userId && !isOrgAdmin);

        const openUserTopUp = (targetRole?: UserRole) => {
          if (isBuAdmin && targetRole === 'org_admin') return;
          setTopUpTarget({
            mode:
              can.canIssueEmergencyTopUp && !isSelfNonOrgAdmin
                ? 'emergency'
                : 'request',
            scopeType: 'user',
            scopeId: row.scopeId,
            scopeName: row.scopeName,
            targetUserRole: targetRole,
            requesterUserId: userId ?? undefined,
            monthlySpendUsd: row.mtdSpendUsd,
            effectiveLimitUsd: row.effectiveLimitUsd,
            monthlyUncapped: row.monthlyUncapped,
            activeTopupUsd: row.activeTopupUsd,
            status: row.status,
          });
        };

        const handleMatchedPerson = (
          person:
            | DirectoryPerson
            | {
                userId: string;
                displayName: string;
                buId: string;
                teamId: string;
                role: UserRole;
                policy: BudgetNode['policy'];
                monthlySpendUsd: number;
                activeTopupUsd: number;
              },
        ) => {
          if (isBuAdmin && person.role === 'org_admin') return;
          if (isTeamManager && (person.role === 'org_admin' || person.role === 'bu_admin')) {
            return;
          }
          if (!can.canEditMemberCaps || isSelfNonOrgAdmin) {
            openUserTopUp(person.role);
            return;
          }
          openPersonPolicy(person);
        };

        if (isSelfNonOrgAdmin) {
          openUserTopUp(role ?? undefined);
          return;
        }

        // Fast path: check in-memory tree users first before querying the paginated user directory.
        const treeUser = units.flatMap((u) => u.teams).flatMap((t) => t.users).find((u) => u.userId === row.scopeId);
        if (treeUser) {
          handleMatchedPerson(treeUser);
          return;
        }

        const openUserCapsFallback = (searchHint?: string | null) => {
          navigate({
            page: 'budgets',
            view: 'users',
            params: { q: searchHint?.trim() || row.scopeName },
          });
        };
        const rowWithIdentity = row as RunwayRowWithIdentity;
        const rowEmail = rowWithIdentity.email?.trim() || null;
        const rowRole = rowWithIdentity.role ?? undefined;

        const handleUnmatchedUser = () => {
          if (isOrgAdmin) {
            openUserTopUp(rowRole);
            return;
          }
          if (rowRole) {
            if (isBuAdmin && rowRole === 'org_admin') return;
            if (isTeamManager && (rowRole === 'org_admin' || rowRole === 'bu_admin')) return;
            if (!can.canEditMemberCaps) {
              openUserTopUp(rowRole);
              return;
            }
          }
          // Do not open a top-up drawer without a verified target role for non-org-admins,
          // and do not silently ignore the click; open User caps filtered to the person instead.
          openUserCapsFallback(rowEmail);
        };

        setLoadingRunwayScopeId(row.scopeId);
        try {
          const matched = await findRunwayUserInDirectory(
            rowWithIdentity,
            getPaginatedUsers,
            () => runwayLookupSeq.current === seq,
          );
          if (runwayLookupSeq.current !== seq) return;
          if (matched) {
            handleMatchedPerson(matched);
          } else {
            handleUnmatchedUser();
          }
        } catch {
          if (runwayLookupSeq.current === seq) {
            handleUnmatchedUser();
          }
        } finally {
          if (runwayLookupSeq.current === seq) {
            setLoadingRunwayScopeId(null);
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canInteractWithRunway, units, teams, org, orgCap, canManageOrgAndBus, canManageTeamInBu, isBuAdmin, isTeamManager, buId, teamId, userId, can.canEditMemberCaps, can.canIssueEmergencyTopUp, openPersonPolicy, forecasts],
  );

  const clearFilters = () => setParams({ q: undefined, status: undefined }, { replace: true });
  const setFilter = (next: BudgetStatusFilter) => setParams({ status: next === 'all' ? undefined : next }, { replace: true });
  const waitingForFilter = filter === 'over' && !forecasts && !forecastError;

  const orgSelector =
    organizations.length > 1 &&
    org &&
    (effectiveView === 'allocations' || effectiveView === 'users' || effectiveView === 'policies') ? (
      <div className="flex flex-wrap items-center gap-2" data-testid="budgets-org-selector">
        <span className="inline-flex items-center gap-1.5 text-caption font-medium text-muted">
          <Building2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          Organization
        </span>
        <Segmented
          label="Select organization"
          value={org.orgId}
          onChange={(nextId) => setSelectedOrgId(nextId)}
          options={organizations.map((o) => ({
            id: o.orgId,
            label: o.name,
            testId: `budgets-org-pill-${o.orgId}`,
          }))}
        />
      </div>
    ) : null;

  const showBulkEditCta =
    Boolean(org) &&
    can.canEditMemberCaps &&
    (effectiveView === 'allocations' || effectiveView === 'users');
  const canManageStructure = can.canManageOrgAndBus || can.canManageTeams;

  return (
    <div className="space-y-[18px]" data-testid="budgets-page">
      <PageBar
        title="Budgets"
        note={effectiveView === 'allocations' && forecasts ? `Updated ${clock(forecasts.generatedAt, forecasts.timezone)}` : undefined}
        actions={
          orgSelector || showBulkEditCta ? (
            <>
              {orgSelector}
              {showBulkEditCta ? (
                <button
                  type="button"
                  id="btn-bulk-edit-user-caps"
                  data-testid="btn-bulk-edit-user-caps"
                  onClick={() => setBulkState({ open: true, selectedUsers: [] })}
                  className="ledger-btn-primary"
                >
                  <Users className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                  Bulk edit user caps
                </button>
              ) : null}
            </>
          ) : undefined
        }
      />
      <ViewTabs page="budgets" views={views} active={effectiveView} />

      {effectiveView === 'requests' ? (
        <PageErrorBoundary resetKey="budgets:requests">
          <Suspense fallback={<BudgetsTabFallback />}>
            <AuditRequestsView />
          </Suspense>
        </PageErrorBoundary>
      ) : !tree && treeError ? (
        <LoadError what="Budgets" detail={treeError} onRetry={() => void reloadTree()} />
      ) : !tree ? (
        <div className="space-y-[18px]" aria-busy="true">
          <Skeleton className="h-12 w-full max-w-xl" />
          <Skeleton className="h-[290px] w-full rounded-2xl" />
          <Skeleton className="h-[480px] w-full rounded-2xl" />
        </div>
      ) : !org || !root ? (
        <Card>
          <EmptyArt scene="list" title="No organization yet" detail="Budgets appear here once setup is finished." />
        </Card>
      ) : effectiveView === 'users' ? (
        <PageErrorBoundary resetKey="budgets:users">
          <Suspense fallback={<BudgetsTabFallback />}>
            <BudgetUserCapsView
              units={units}
              teams={teams}
              version={version}
              onEditCap={(person) => openPersonPolicy(person)}
              onTopUp={(person, mode) => {
                if (mode === 'emergency' && isBuAdmin && person.role === 'org_admin') return;
                setTopUpTarget({
                  mode,
                  scopeType: 'user',
                  scopeId: person.userId,
                  scopeName: person.displayName,
                  targetUserRole: person.role,
                  requesterUserId: userId ?? undefined,
                  dailySpendUsd: person.dailySpendUsd,
                  dailyLimitUsd: person.dailyLimitUsd,
                  targetPeriod: 'daily',
                  isOrgAdmin,
                  monthlySpendUsd: person.monthlySpendUsd,
                  effectiveLimitUsd: person.effectiveLimitUsd,
                  monthlyUncapped: Boolean(person.monthlyUncapped || person.policy.monthlyUncapped),
                  activeTopupUsd: person.activeTopupUsd,
                  status: person.effectiveStatus ?? person.status,
                });
              }}
              onBulkCaps={({ selectedUsers, unitId, teamId: tId, resetToInherited }) =>
                setBulkState({
                  open: true,
                  selectedUsers,
                  unitId,
                  teamId: tId,
                  resetToInherited,
                })
              }
            />
          </Suspense>
        </PageErrorBoundary>
      ) : effectiveView === 'policies' ? (
        <PageErrorBoundary resetKey="budgets:policies">
          <Suspense fallback={<BudgetsTabFallback />}>
            <BudgetPoliciesView org={org} onChanged={afterChange} />
          </Suspense>
        </PageErrorBoundary>
      ) : (
        <div className="space-y-[18px]" data-testid="hierarchy-page">
          {treeError ? <LoadError what="Latest budget figures" detail={treeError} onRetry={() => void reloadTree()} /> : null}

          {outlook ? (
            <Outlook
              testId="budgets-outlook"
              icon={OUTLOOK_ICONS[outlook.tone] ?? Wallet}
              tone={outlook.tone}
              title={outlook.title}
              detail={
                overBy > 0.5 ? (
                  <span data-testid="budgets-overallocation-note">
                    Business unit caps add up to <b>{formatCapMoney(unitCaps)}</b>, which is <b>{formatCapMoney(overBy)} more</b> than the organization cap.
                  </span>
                ) : (
                  <>
                    <b>{formatMoney(root.node.monthlySpendUsd)}</b> {rootCap === null ? 'used this month (uncapped).' : `of ${formatCapMoney(rootCap)} used this month.`}
                  </>
                )
              }
            />
          ) : (
            <Skeleton className="h-[52px] w-full max-w-xl" />
          )}

          <Grid>
            <ActiveCapsMonitorCard
              scopeType={runwayRootScope?.scopeType}
              scopeId={runwayRootScope?.scopeId}
              version={version}
              canEditMemberCaps={can.canEditMemberCaps}
              canManageOrgAndBus={canManageOrgAndBus}
              canManageTeamInBu={(scopeId) => {
                const tm = teams.find((t) => t.teamId === scopeId);
                return tm ? canManageTeamInBu(tm.buId) : false;
              }}
              canIssueEmergencyTopUp={can.canIssueEmergencyTopUp}
              isOrgAdmin={isOrgAdmin}
              isBuAdmin={isBuAdmin}
              isTeamManager={isTeamManager}
              currentUserId={userId}
              onBoostUser={(entry, mode) => {
                setTopUpTarget({
                  mode,
                  scopeType: 'user',
                  scopeId: entry.userId,
                  scopeName: entry.displayName,
                  targetUserRole: entry.role,
                  requesterUserId: userId ?? undefined,
                  dailySpendUsd: entry.dailySpendUsd + entry.dailyInflightUsd,
                  dailyLimitUsd: entry.dailyLimitUsd,
                  targetPeriod: 'daily',
                  isOrgAdmin,
                  monthlySpendUsd: entry.monthlySpendUsd,
                  effectiveLimitUsd: entry.monthlyLimitUsd,
                  monthlyUncapped: entry.monthlyUncapped,
                  activeTopupUsd: entry.activeTopupUsd,
                  status: entry.effectiveStatus,
                });
              }}
              onEditUserCap={(entry) => void handleEditLiveCapUser(entry)}
              onBoostPool={(pool, mode) => {
                setTopUpTarget({
                  mode,
                  scopeType: pool.scopeType,
                  scopeId: pool.scopeId,
                  scopeName: pool.scopeName,
                  requesterUserId: userId ?? undefined,
                  targetPeriod: 'monthly',
                  isOrgAdmin,
                  monthlySpendUsd: pool.monthlySpendUsd,
                  effectiveLimitUsd: pool.effectiveLimitUsd,
                  monthlyUncapped: pool.monthlyUncapped,
                  activeTopupUsd: pool.activeTopupUsd,
                  status: pool.status,
                });
              }}
              onEditPoolCap={handleEditLiveCapPool}
              onReviewRequests={() => navigate({ page: 'budgets', view: 'requests' })}
            />

            <DeveloperDefaultsCard
              canEdit={isOrgAdmin}
              version={version}
              onUpdated={afterChange}
              onSelectScopeOverride={(scope) => {
                if (scope.scopeType === 'bu' && canManageOrgAndBus) {
                  const bu = units.find((u) => u.buId === scope.scopeId);
                  if (bu) editCap('bu', bu.buId, bu, orgCap);
                  return;
                }
                if (scope.scopeType === 'team') {
                  const bu = units.find((u) => u.teams.some((t) => t.teamId === scope.scopeId));
                  const tm = bu?.teams.find((t) => t.teamId === scope.scopeId);
                  if (bu && tm && canManageTeamInBu(tm.buId)) {
                    editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId);
                  }
                }
              }}
            />

            <BudgetMapCard root={root} onMove={canMove ? () => setMoveOpen(true) : undefined} />

            {runwayRootScope && can.canViewOrgAndFinops ? (
              <MonthPaceCard scopeType={runwayRootScope.scopeType} scopeId={runwayRootScope.scopeId} version={version} />
            ) : null}

            {runwayRootScope ? (
              <BudgetRunwayCard
                rootScope={runwayRootScope}
                allowUnits={root.kind !== 'team' && !isTeamManager}
                defaultLevel={root.kind === 'org' && !isTeamManager && !isBuAdmin ? 'bu' : 'team'}
                version={version}
                selectedScopeId={loadingRunwayScopeId ?? policyTarget?.scopeId ?? topUpTarget?.scopeId ?? null}
                onSelectRow={canInteractWithRunway ? (row) => void handleSelectRunwayRow(row) : undefined}
              />
            ) : null}

            <Card flush label="Business units and teams" testId="budgets-table-card">
              <div className="flex flex-wrap items-center gap-2.5 px-4 py-3.5">
                <SearchBox
                  value={query}
                  onChange={(q) => setParams({ q: q || undefined }, { replace: true })}
                  label="Search business units or teams"
                  placeholder="Search units or teams"
                  testId="budgets-search-input"
                />
                <Segmented
                  label="Filter by budget status"
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { id: 'all', label: 'All', testId: 'budgets-status-all' },
                    { id: 'over', label: 'Overrun risk', count: counts.over, testId: 'budgets-status-over' },
                    { id: 'near_cap', label: 'Near limit', count: counts.near_cap, testId: 'budgets-status-near_cap' },
                    { id: 'stopped', label: 'Limit reached', count: counts.stopped, testId: 'budgets-status-stopped' },
                  ]}
                />
                <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                  {filtered ? (
                    <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                      Clear filters
                    </button>
                  ) : canOpenAll ? (
                    <button type="button" data-testid="budgets-expand-toggle" onClick={toggleAll} className="ledger-btn-secondary">
                      {allOpen ? 'Collapse all' : 'Expand all'}
                    </button>
                  ) : null}
                  {moreItems.length > 0 ? (
                    <MenuButton label="More" items={moreItems} align="right" testId="budgets-more-menu" />
                  ) : null}
                  {canOpenOrganization ? (
                    <Link
                      to={{ page: 'organization' }}
                      data-testid="budgets-manage-structure-link"
                      className={`${linkClass} sm:inline-flex! items-center gap-1 whitespace-nowrap px-1.5 text-small`}
                    >
                      {canManageStructure ? 'Manage structure' : 'View structure'}
                      <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    </Link>
                  ) : null}
                </div>
              </div>

              {forecastError && !forecasts ? (
                <div className="px-4 pb-3.5">
                  <LoadError what="Spend forecasts" detail={forecastError} onRetry={retry} />
                </div>
              ) : null}

              <BudgetTable
                org={org}
                rootKind={root.kind}
                showOrgRow={showOrgRow}
                rows={waitingForFilter ? [] : rows}
                forecasts={forecasts}
                failed={Boolean(forecastError)}
                showArchived={showArchived}
                onToggle={toggle}
                orgActions={{ items: orgMenuItems, onEdit: canManageOrgAndBus ? () => editCap('org', org.orgId, org, null) : undefined }}
                unitActions={(bu) => ({
                  items: buildUnitMenuItems(bu),
                  onEdit: canManageOrgAndBus ? () => editCap('bu', bu.buId, bu, orgCap) : undefined,
                })}
                teamActions={(tm, bu) => ({
                  items: buildTeamMenuItems(tm),
                  onEdit: canManageTeamInBu(tm.buId)
                    ? () => editCap('team', tm.teamId, tm, bu.policy.monthlyUncapped ? null : bu.effectiveLimitUsd, bu.buId)
                    : undefined,
                })}
                empty={
                  waitingForFilter ? (
                    <Skeleton className="my-3 h-40 w-full" />
                  ) : rows.length > 0 || showOrgRow ? undefined : filtered ? (
                    <EmptyArt
                      size="sm"
                      scene={filter === 'over' && !query ? 'done' : 'search'}
                      title={filter === 'over' && !query ? 'No budgets projected to exceed cap' : 'No matching business units or teams'}
                      detail={filter === 'over' && !query ? 'At the current pace, all budgets stay within cap through month-end.' : 'Try another search or filter.'}
                      action={
                        <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                          Clear filters
                        </button>
                      }
                    />
                  ) : (
                    <EmptyArt
                      size="sm"
                      scene="list"
                      title="No business units yet"
                      detail="Create business units and teams under Organization to assign shared monthly budgets."
                      action={
                        canOpenOrganization ? (
                          <Link to={{ page: 'organization' }} className="ledger-btn-secondary">
                            Open Units &amp; teams
                          </Link>
                        ) : undefined
                      }
                    />
                  )
                }
              />
            </Card>
          </Grid>
        </div>
      )}

      <PolicyDrawer target={policyTarget} models={models} orgTimezone={orgTimezone} operatorEmail={email} onClose={() => setPolicyTarget(null)} onSaved={afterChange} />
      <TopUpDrawer
        target={topUpTarget}
        userRole={role}
        currentUserId={userId}
        currentBuId={buId}
        currentTeamId={teamId}
        currentEmail={email}
        tree={tree}
        onClose={() => setTopUpTarget(null)}
        onCompleted={afterChange}
      />
      <BulkApplyCapDrawer
        open={bulkState.open}
        onClose={() => setBulkState((prev) => ({ ...prev, open: false }))}
        onApplied={() => {
          setBulkState((prev) => ({ ...prev, open: false, selectedUsers: [] }));
          afterChange();
        }}
        isOrgAdmin={isOrgAdmin}
        isTeamManager={isTeamManager}
        userTeamId={teamId}
        manageableUnits={manageableUnits}
        manageableTeams={manageableTeams}
        defaultUnitId={bulkState.unitId}
        defaultTeamId={bulkState.teamId}
        selectedUsers={bulkState.selectedUsers}
        initialResetToInherited={bulkState.resetToInherited}
      />
      <RebalanceBudgetDialog open={moveOpen} onClose={() => setMoveOpen(false)} onApplied={afterChange} units={units} teams={teams} />
    </div>
  );
}
