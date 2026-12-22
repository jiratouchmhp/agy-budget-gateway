import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BusinessUnitNode, ModelCatalogEntry, ScopeType, TeamNode } from '@agy/shared';
import { ChevronDown, ChevronRight, Search, X } from 'lucide-react';
import { getModels, getOpsSettings } from '../api/client';
import { AssignMembersDrawer, type AssignMembersTarget } from '../components/AssignMembersDrawer';
import { BudgetBar } from '../components/BudgetBar';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import { RebalanceBudgetDialog } from '../components/budgets/RebalanceBudgetDialog';
import {
  buildAncestorAllowedModels,
  describeAbnormalBudgetStatus,
  formatCapMoney,
  formatLeftMoney,
  formatTableMoney,
  readExpandedUnitsStorage,
  writeExpandedUnitsStorage,
  type FlatTeam,
} from '../components/budgets/budgetsUtils';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { EmptyNote, LoadError, PageHeader, Skeleton, linkClass } from '../components/ui/Page';
import { Link, useRoute } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatShortDate, formatUsdSubtitle, pluralize } from '../utils/format';

type BudgetStatusFilter = 'all' | 'near_cap' | 'stopped';

function parseBudgetStatusFilter(raw?: string): BudgetStatusFilter {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'near_cap':
    case 'alert':
    case 'downgraded':
      return 'near_cap';
    case 'stopped':
    case 'blocked':
      return 'stopped';
    default:
      return 'all';
  }
}

function matchesStatusFilter(
  status: 'healthy' | 'alert' | 'downgraded' | 'blocked',
  filter: BudgetStatusFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'stopped') return status === 'blocked';
  return status === 'alert' || status === 'downgraded';
}

export function BudgetsPage() {
  const { route, navigate, setParams } = useRoute();
  const {
    role,
    can,
    userId,
    email,
    buId: currentBuId,
    teamId: userTeamId,
    capabilities,
    tree,
    treeError,
    reloadTree,
    refreshInbox,
  } = useSession();

  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const isFinopsViewer = role === 'finops_viewer';

  const canManageOrgAndBus = isOrgAdmin && can.canManageOrgAndBus;
  const canManageTeams = can.canManageTeams;
  const canBulkApplyCaps = can.canEditMemberCaps;

  const canManageTeamInBu = useCallback(
    (unitId: string) => isOrgAdmin || (isBuAdmin && (!currentBuId || unitId === currentBuId)),
    [isOrgAdmin, isBuAdmin, currentBuId],
  );

  const canInspectTeamUsage = useCallback(
    (tm: { buId: string; teamId: string }) =>
      isOrgAdmin ||
      isFinopsViewer ||
      (isBuAdmin && (!currentBuId || tm.buId === currentBuId)) ||
      (isTeamManager && Boolean(userTeamId) && tm.teamId === userTeamId),
    [isOrgAdmin, isFinopsViewer, isBuAdmin, currentBuId, isTeamManager, userTeamId],
  );

  const urlQ = route.params.q ?? '';
  const statusFilter = parseBudgetStatusFilter(route.params.status);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  // Lazy-loaded metadata for PolicyDrawer (fetched at most once when drawer opens)
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const policyMetaLoadedRef = useRef(false);

  // Drawers & dialogs
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [assignTarget, setAssignTarget] = useState<AssignMembersTarget | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [rebalanceOpen, setRebalanceOpen] = useState(false);

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 180);
    },
    [setParams],
  );

  const ensurePolicyMetadata = useCallback(() => {
    if (policyMetaLoadedRef.current) return;
    policyMetaLoadedRef.current = true;
    getModels()
      .then((list) => setModels(list))
      .catch(() => {
        // Fallback labels handle missing model catalog cleanly
      });
    if (can.canViewSettingsReadOnly) {
      getOpsSettings()
        .then((ops) => {
          if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
        })
        .catch(() => {
          // Keep default UTC
        });
    }
  }, [can.canViewSettingsReadOnly]);

  const openPolicyDrawer = useCallback(
    (target: PolicyTarget) => {
      ensurePolicyMetadata();
      setPolicyTarget(target);
    },
    [ensurePolicyMetadata],
  );

  const primaryOrg = tree?.organizations[0] ?? null;
  const businessUnits = useMemo(() => primaryOrg?.businessUnits ?? [], [primaryOrg]);
  const activeBusinessUnits = useMemo(
    () => businessUnits.filter((bu) => bu.active),
    [businessUnits],
  );
  const archivedScopeCount = useMemo(
    () =>
      businessUnits.reduce(
        (acc, bu) => acc + (bu.active ? 0 : 1) + bu.teams.filter((t) => !t.active).length,
        0,
      ),
    [businessUnits],
  );
  const visibleUnits = useMemo(
    () => (showArchived ? businessUnits : activeBusinessUnits),
    [showArchived, businessUnits, activeBusinessUnits],
  );

  const allTeams = useMemo<FlatTeam[]>(
    () => businessUnits.flatMap((bu) => bu.teams.map((t) => ({ ...t, buName: bu.name }))),
    [businessUnits],
  );
  const manageableUnits = useMemo(
    () =>
      isBuAdmin && currentBuId
        ? businessUnits.filter((bu) => bu.buId === currentBuId)
        : businessUnits,
    [businessUnits, isBuAdmin, currentBuId],
  );
  const manageableTeams = useMemo(
    () => (isBuAdmin && currentBuId ? allTeams.filter((t) => t.buId === currentBuId) : allTeams),
    [allTeams, isBuAdmin, currentBuId],
  );
  const activeTeamsInScope = useMemo(
    () => manageableTeams.filter((t) => t.active),
    [manageableTeams],
  );
  const drawerOrganizations = useMemo(() => {
    const orgs = tree?.organizations ?? [];
    if (!isBuAdmin || !currentBuId) return orgs;
    return orgs.map((org) => ({
      ...org,
      businessUnits: org.businessUnits.filter((bu) => bu.buId === currentBuId),
    }));
  }, [tree, isBuAdmin, currentBuId]);

  const totalVisibleTeamCount = useMemo(
    () =>
      visibleUnits.reduce(
        (sum, u) => sum + (showArchived ? u.teams.length : u.teams.filter((t) => t.active).length),
        0,
      ),
    [visibleUnits, showArchived],
  );

  // Expanded unit rows: default closed when > 10 teams, open when <= 10 teams; persisted in sessionStorage
  const [expandedUnits, setExpandedUnits] = useState<Set<string>>(() => new Set());
  const expandedInitRef = useRef(false);

  useEffect(() => {
    if (expandedInitRef.current || !primaryOrg) return;
    expandedInitRef.current = true;
    const stored = readExpandedUnitsStorage();
    if (stored !== null) {
      setExpandedUnits(new Set(stored));
      return;
    }
    if (totalVisibleTeamCount > 10) {
      setExpandedUnits(new Set());
    } else {
      setExpandedUnits(new Set(visibleUnits.map((u) => u.buId)));
    }
  }, [primaryOrg, totalVisibleTeamCount, visibleUnits]);

  const toggleUnit = useCallback((buId: string) => {
    setExpandedUnits((prev) => {
      const next = new Set(prev);
      if (next.has(buId)) next.delete(buId);
      else next.add(buId);
      writeExpandedUnitsStorage(next);
      return next;
    });
  }, []);

  const hasActiveFilter = Boolean(urlQ.trim()) || statusFilter !== 'all';

  // Filtered units and teams; when searching or filtering, automatically show matching teams
  const filteredUnitRows = useMemo(() => {
    const qLower = urlQ.trim().toLowerCase();
    const out: Array<{
      bu: BusinessUnitNode;
      teams: TeamNode[];
      forceExpanded: boolean;
    }> = [];

    for (const bu of visibleUnits) {
      const baseTeams = showArchived ? bu.teams : bu.teams.filter((t) => t.active);

      if (!hasActiveFilter) {
        out.push({ bu, teams: baseTeams, forceExpanded: false });
        continue;
      }

      const buTextMatches =
        !qLower ||
        bu.name.toLowerCase().includes(qLower) ||
        (bu.costCenter ?? '').toLowerCase().includes(qLower) ||
        (bu.buAdminEmail ?? '').toLowerCase().includes(qLower);
      const buStatusMatches = matchesStatusFilter(bu.status, statusFilter);
      const buDirectMatch = buTextMatches && buStatusMatches;

      const matchingTeams = baseTeams.filter((t) => {
        const textOk =
          !qLower ||
          buTextMatches ||
          t.name.toLowerCase().includes(qLower) ||
          (t.managerEmail ?? '').toLowerCase().includes(qLower);
        const statusOk = matchesStatusFilter(t.status, statusFilter);
        return textOk && statusOk;
      });

      if (buDirectMatch || matchingTeams.length > 0) {
        out.push({
          bu,
          teams: matchingTeams.length > 0 ? matchingTeams : buDirectMatch && !qLower ? [] : baseTeams,
          forceExpanded: matchingTeams.length > 0,
        });
      }
    }

    return out;
  }, [visibleUnits, showArchived, hasActiveFilter, urlQ, statusFilter]);

  const expandableUnitIds = useMemo(
    () => filteredUnitRows.filter((row) => row.teams.length > 0).map((row) => row.bu.buId),
    [filteredUnitRows],
  );
  const allExpanded =
    expandableUnitIds.length > 0 && expandableUnitIds.every((id) => expandedUnits.has(id));

  function handleExpandCollapseAll() {
    if (allExpanded) {
      setExpandedUnits(new Set());
      writeExpandedUnitsStorage([]);
    } else {
      const next = new Set(expandableUnitIds);
      setExpandedUnits(next);
      writeExpandedUnitsStorage(next);
    }
  }

  // Over-allocation check: sum of active unit caps vs organization monthly cap
  const allocatedUnitCapsUsd = useMemo(
    () =>
      activeBusinessUnits.reduce(
        (acc, b) => acc + (b.policy.monthlyUncapped ? 0 : b.effectiveLimitUsd),
        0,
      ),
    [activeBusinessUnits],
  );
  const orgOverAllocatedBy =
    primaryOrg &&
    !primaryOrg.policy.monthlyUncapped &&
    primaryOrg.effectiveLimitUsd > 0 &&
    allocatedUnitCapsUsd > primaryOrg.effectiveLimitUsd
      ? allocatedUnitCapsUsd - primaryOrg.effectiveLimitUsd
      : 0;

  const canRebalance = useMemo(() => {
    if (!isOrgAdmin) return false;
    const cappedTeams = allTeams.filter(
      (t) => t.active && !t.policy.monthlyUncapped && t.effectiveLimitUsd > 0,
    ).length;
    const cappedUnits = activeBusinessUnits.filter(
      (u) => !u.policy.monthlyUncapped && u.effectiveLimitUsd > 0,
    ).length;
    return cappedTeams >= 2 || cappedUnits >= 2;
  }, [isOrgAdmin, allTeams, activeBusinessUnits]);

  const handleAfterBudgetMutation = useCallback(() => {
    void reloadTree();
    refreshInbox();
  }, [reloadTree, refreshInbox]);

  const moreMenuItems = useMemo<MenuItem[]>(() => {
    if (!primaryOrg) return [];
    const items: MenuItem[] = [];
    if (canManageOrgAndBus) {
      items.push({
        id: 'add-unit',
        label: 'Add business unit',
        onSelect: () => setEntityDrawer({ kind: 'bu', defaultOrgId: primaryOrg.orgId }),
      });
    }
    if (canBulkApplyCaps) {
      items.push({
        id: 'bulk-apply-cap',
        label: 'Set cap for many people',
        hint: 'Update personal monthly and daily caps together',
        onSelect: () => setBulkOpen(true),
      });
    }
    if (canRebalance) {
      items.push({
        id: 'rebalance-budget',
        label: 'Move budget between teams',
        hint: 'Shift unused cap without raising the organization total',
        onSelect: () => setRebalanceOpen(true),
      });
    }
    if (archivedScopeCount > 0) {
      items.push({
        id: 'toggle-archived',
        label: showArchived
          ? 'Hide archived units and teams'
          : `Show archived (${archivedScopeCount})`,
        onSelect: () => setShowArchived((v) => !v),
      });
    }
    return items;
  }, [
    primaryOrg,
    canManageOrgAndBus,
    canBulkApplyCaps,
    canRebalance,
    archivedScopeCount,
    showArchived,
  ]);

  const orgMenuItems = useMemo<MenuItem[]>(() => {
    if (!primaryOrg) return [];
    const items: MenuItem[] = [
      {
        id: 'org-costs',
        label: 'See costs',
        onSelect: () =>
          navigate({
            page: 'costs',
            params: { scopeType: 'org', scopeId: primaryOrg.orgId },
          }),
      },
      {
        id: 'org-people',
        label: 'See people',
        onSelect: () => navigate({ page: 'people' }),
      },
    ];
    if (isOrgAdmin && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'org-topup',
        label: 'Give extra budget',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'org',
            scopeId: primaryOrg.orgId,
            scopeName: primaryOrg.name,
            monthlySpendUsd: primaryOrg.monthlySpendUsd,
            effectiveLimitUsd: primaryOrg.effectiveLimitUsd,
            monthlyUncapped: primaryOrg.policy.monthlyUncapped,
            activeTopupUsd: primaryOrg.activeTopupUsd,
            status: primaryOrg.status,
          }),
      });
    }
    if (canManageOrgAndBus) {
      items.push({
        id: 'org-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-org', org: primaryOrg }),
      });
    }
    return items;
  }, [primaryOrg, navigate, isOrgAdmin, can.canIssueEmergencyTopUp, canManageOrgAndBus]);

  function buildUnitMenuItems(bu: BusinessUnitNode): MenuItem[] {
    const items: MenuItem[] = [];
    if (!isTeamManager) {
      items.push({
        id: 'bu-costs',
        label: 'See costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'bu', scopeId: bu.buId } }),
      });
    }
    items.push({
      id: 'bu-people',
      label: 'See people',
      onSelect: () =>
        navigate({ page: 'people', params: { scopeType: 'bu', scopeId: bu.buId } }),
    });
    if (isOrgAdmin && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'bu-topup',
        label: 'Give extra budget',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            monthlySpendUsd: bu.monthlySpendUsd,
            effectiveLimitUsd: bu.effectiveLimitUsd,
            monthlyUncapped: bu.policy.monthlyUncapped,
            activeTopupUsd: bu.activeTopupUsd,
            status: bu.status,
          }),
      });
    }
    if (canManageOrgAndBus) {
      items.push({
        id: 'bu-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-bu', bu }),
      });
      const cannotDelete = bu.active && activeBusinessUnits.length <= 1;
      items.push({
        id: 'bu-delete',
        label: 'Delete unit',
        hint: cannotDelete ? 'Cannot delete the only active unit' : undefined,
        disabled: cannotDelete,
        danger: true,
        onSelect: () =>
          setDeleteTarget({
            kind: 'bu',
            bu,
            alternateBus: activeBusinessUnits.filter((alt) => alt.buId !== bu.buId),
          }),
      });
    }
    return items;
  }

  function buildTeamMenuItems(tm: TeamNode, bu: BusinessUnitNode): MenuItem[] {
    const items: MenuItem[] = [];
    if (canInspectTeamUsage(tm)) {
      items.push({
        id: 'team-costs',
        label: 'See costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'team', scopeId: tm.teamId } }),
      });
    }
    items.push({
      id: 'team-people',
      label: 'See people',
      onSelect: () =>
        navigate({ page: 'people', params: { scopeType: 'team', scopeId: tm.teamId } }),
    });
    if (canManageTeamInBu(tm.buId) && can.canIssueEmergencyTopUp) {
      items.push({
        id: 'team-topup',
        label: 'Give extra budget',
        onSelect: () =>
          setTopUpTarget({
            mode: 'emergency',
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            monthlySpendUsd: tm.monthlySpendUsd,
            effectiveLimitUsd: tm.effectiveLimitUsd,
            monthlyUncapped: tm.policy.monthlyUncapped,
            activeTopupUsd: tm.activeTopupUsd,
            status: tm.status,
          }),
      });
    } else if (isTeamManager && userTeamId === tm.teamId) {
      items.push({
        id: 'team-request-topup',
        label: 'Ask for extra budget',
        onSelect: () =>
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
          }),
      });
    }
    if (canManageTeamInBu(tm.buId)) {
      items.push({
        id: 'team-edit',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-team', team: tm }),
      });
      items.push({
        id: 'team-assign',
        label: 'Assign members',
        hint: !tm.active ? 'Restore team before adding members' : undefined,
        disabled: !tm.active,
        onSelect: () => setAssignTarget({ team: tm, buName: bu.name }),
      });
      const cannotDelete = tm.active && activeTeamsInScope.length <= 1;
      items.push({
        id: 'team-delete',
        label: 'Delete team',
        hint: cannotDelete ? 'Cannot delete the only active team' : undefined,
        disabled: cannotDelete,
        danger: true,
        onSelect: () =>
          setDeleteTarget({
            kind: 'team',
            team: tm,
            alternateTeams: activeTeamsInScope
              .filter((alt) => alt.teamId !== tm.teamId)
              .map((alt) => ({
                teamId: alt.teamId,
                name: alt.name,
                buName: alt.buName,
              })),
          }),
      });
    }
    return items;
  }

  function openScopePolicy(
    scopeType: ScopeType,
    scopeId: string,
    scopeName: string,
    policy: BusinessUnitNode['policy'],
    monthlySpendUsd: number,
    activeTopupUsd: number,
    parentLimitUsd: number | null,
    buId?: string,
  ) {
    openPolicyDrawer({
      scopeType,
      scopeId,
      scopeName,
      policy,
      monthlySpendUsd,
      activeTopupUsd,
      parentLimitUsd,
      ancestorAllowedModels: buildAncestorAllowedModels(
        primaryOrg,
        businessUnits,
        allTeams,
        scopeType,
        buId,
      ),
    });
  }

  const orgLeft = primaryOrg
    ? formatLeftMoney(
        primaryOrg.monthlySpendUsd,
        primaryOrg.effectiveLimitUsd,
        Boolean(primaryOrg.policy.monthlyUncapped),
      )
    : null;
  const orgStatusNote = primaryOrg
    ? describeAbnormalBudgetStatus(primaryOrg.status, primaryOrg.policy.alertPct1)
    : null;

  return (
    <div className="space-y-6" data-testid="budgets-page">
      <PageHeader
        title="Budgets"
        lede={
          primaryOrg
            ? `Monthly caps for ${pluralize(primaryOrg.buCount, 'business unit')} and ${pluralize(primaryOrg.teamCount, 'team')}.`
            : 'Monthly caps across your organization, business units, and teams.'
        }
        actions={
          primaryOrg ? (
            <>
              {moreMenuItems.length > 0 ? (
                <MenuButton
                  label="More"
                  items={moreMenuItems}
                  align="right"
                  testId="budgets-more-menu"
                />
              ) : null}
              {canManageTeams && manageableUnits.length > 0 ? (
                <button
                  type="button"
                  id="btn-new-team"
                  data-testid="btn-new-team"
                  onClick={() =>
                    setEntityDrawer({
                      kind: 'team',
                      defaultOrgId: primaryOrg.orgId,
                      defaultBuId:
                        (isBuAdmin && currentBuId) ||
                        manageableUnits.find((b) => b.active)?.buId ||
                        manageableUnits[0]?.buId,
                    })
                  }
                  className="ledger-btn-primary"
                >
                  Add team
                </button>
              ) : null}
            </>
          ) : null
        }
      />

      {!tree && treeError ? (
        <LoadError
          what="Budgets"
          detail={treeError}
          onRetry={() => void reloadTree()}
        />
      ) : !tree || !primaryOrg ? (
        <div className="space-y-4" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : (
        <div className="space-y-4" data-testid="hierarchy-page">
          {treeError ? (
            <LoadError
              what="Latest budget figures"
              detail={treeError}
              onRetry={() => void reloadTree()}
            />
          ) : null}

          {orgOverAllocatedBy > 0 ? (
            <p
              data-testid="budgets-overallocation-note"
              className="text-small text-status-alert"
            >
              Business unit caps add up to {formatCapMoney(allocatedUnitCapsUsd)}, which is{' '}
              {formatCapMoney(orgOverAllocatedBy)} above the organization cap of{' '}
              {formatCapMoney(primaryOrg.effectiveLimitUsd)}. Requests still stop at the
              organization cap.
            </p>
          ) : null}

          {/* Search, status filter, and expand/collapse controls */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-72">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  data-testid="budgets-search-input"
                  aria-label="Search units and teams"
                  value={searchInput}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  placeholder="Search units, teams, or cost centres…"
                  className="preline-search-soft h-10 sm:h-9 w-full py-1 pr-8 pl-8 text-small"
                />
                {searchInput ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => handleSearchChange('')}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <div
                role="group"
                aria-label="Filter by budget status"
                className="inline-flex rounded-lg border border-line bg-well p-0.5 text-small"
              >
                {(
                  [
                    ['all', 'All'],
                    ['near_cap', 'Near cap'],
                    ['stopped', 'Stopped'],
                  ] as const
                ).map(([id, label]) => {
                  const active = statusFilter === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`budgets-status-${id}`}
                      aria-pressed={active}
                      onClick={() =>
                        setParams(
                          { status: id === 'all' ? undefined : id },
                          { replace: true },
                        )
                      }
                      className={cn(
                        'min-h-9 sm:min-h-8 rounded-md px-3 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                        active
                          ? 'bg-card text-ink shadow-xs'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {hasActiveFilter ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput('');
                    setParams({ q: undefined, status: undefined }, { replace: true });
                  }}
                  className="ledger-btn-secondary"
                >
                  Clear filters
                </button>
              ) : expandableUnitIds.length > 0 ? (
                <button
                  type="button"
                  data-testid="budgets-expand-toggle"
                  onClick={handleExpandCollapseAll}
                  className="ledger-btn-secondary"
                >
                  {allExpanded ? 'Collapse all' : 'Expand all'}
                </button>
              ) : null}
            </div>
          </div>

          {/* Collapsible Organization -> Business Unit -> Team table */}
          <div className="rounded-xl border border-line bg-card">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[840px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    <th scope="col" className="ledger-th min-w-[240px]">
                      Name
                    </th>
                    <th scope="col" className="ledger-th w-52">
                      Used this month
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Cap
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Left
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      People
                    </th>
                    <th scope="col" className="ledger-th">
                      Status
                    </th>
                    <th scope="col" className="ledger-th text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {/* Organization anchor row */}
                  <tr
                    data-testid={`budget-row-org-${primaryOrg.orgId}`}
                    className="bg-paper/60"
                  >
                    <td className="px-3.5 py-3">
                      <div className="min-w-0">
                        <p className="font-semibold text-ink">{primaryOrg.name}</p>
                        <p className="mt-0.5 text-caption text-muted">
                          Organization
                          {primaryOrg.costCenter ? ` · ${primaryOrg.costCenter}` : ''}
                          {' · '}
                          {pluralize(primaryOrg.buCount, 'unit')} ·{' '}
                          {pluralize(primaryOrg.teamCount, 'team')}
                        </p>
                      </div>
                    </td>
                    <td className="px-3.5 py-3">
                      <div className="space-y-1.5">
                        <div className="flex items-baseline justify-between gap-2 font-mono-tabular">
                          <span
                            data-total-usd={primaryOrg.monthlySpendUsd}
                            title={formatUsdSubtitle(primaryOrg.monthlySpendUsd, 2) ?? undefined}
                            className="font-semibold text-ink"
                          >
                            {formatTableMoney(primaryOrg.monthlySpendUsd)}
                          </span>
                          {!primaryOrg.policy.monthlyUncapped ? (
                            <span className="text-caption text-muted">
                              {Math.round(primaryOrg.utilizationPct)}%
                            </span>
                          ) : null}
                        </div>
                        {!primaryOrg.policy.monthlyUncapped ? (
                          <BudgetBar
                            utilizationPct={primaryOrg.utilizationPct}
                            status={primaryOrg.status}
                            alertPct1={primaryOrg.policy.alertPct1}
                            downgradePct={primaryOrg.policy.downgradePct}
                            compact
                            ariaLabel={`${primaryOrg.name}: ${Math.round(primaryOrg.utilizationPct)}% of monthly cap used`}
                          />
                        ) : null}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                      {primaryOrg.policy.monthlyUncapped ? (
                        <span className="text-muted">No cap</span>
                      ) : (
                        <>
                          <span className="font-medium">
                            {formatCapMoney(primaryOrg.effectiveLimitUsd)}
                          </span>
                          {primaryOrg.activeTopupUsd > 0 ? (
                            <span className="mt-0.5 block text-caption text-positive">
                              +{formatCapMoney(primaryOrg.activeTopupUsd)} extra
                            </span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                      {orgLeft ? (
                        <span className={orgLeft.over ? 'font-medium text-status-blocked' : 'text-mid'}>
                          {orgLeft.text}
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                      <Link to={{ page: 'people' }} className={linkClass}>
                        {primaryOrg.userCount.toLocaleString('en-US')}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3">
                      {orgStatusNote ? (
                        <span className={`text-small font-medium ${orgStatusNote.toneClass}`}>
                          {orgStatusNote.label}
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        {canManageOrgAndBus ? (
                          <button
                            type="button"
                            data-testid="btn-edit-org-cap"
                            onClick={() =>
                              openScopePolicy(
                                'org',
                                primaryOrg.orgId,
                                primaryOrg.name,
                                primaryOrg.policy,
                                primaryOrg.monthlySpendUsd,
                                primaryOrg.activeTopupUsd,
                                null,
                              )
                            }
                            className="ledger-btn-secondary h-10 sm:h-8 px-2.5 text-small"
                          >
                            Edit cap
                          </button>
                        ) : null}
                        <MenuButton
                          icon
                          label={`Actions for ${primaryOrg.name}`}
                          items={orgMenuItems}
                          testId={`btn-org-menu-${primaryOrg.orgId}`}
                        />
                      </div>
                    </td>
                  </tr>

                  {/* Business Units and their collapsible Teams */}
                  {filteredUnitRows.map(({ bu, teams, forceExpanded }) => {
                    const isOpen = forceExpanded || expandedUnits.has(bu.buId);
                    const unitLeft = formatLeftMoney(
                      bu.monthlySpendUsd,
                      bu.effectiveLimitUsd,
                      Boolean(bu.policy.monthlyUncapped),
                    );
                    const unitStatusNote = describeAbnormalBudgetStatus(
                      bu.status,
                      bu.policy.alertPct1,
                    );
                    const activeTeamsCount = bu.teams.filter((t) => t.active).length;

                    return (
                      <Fragment key={bu.buId}>
                        <tr
                          data-testid={`budget-row-bu-${bu.buId}`}
                          className="transition-colors hover:bg-surface-hover"
                        >
                          <td className="px-3.5 py-3">
                            <div className="flex items-start gap-2">
                              {teams.length > 0 ? (
                                <button
                                  type="button"
                                  data-testid={`budget-toggle-bu-${bu.buId}`}
                                  aria-expanded={isOpen}
                                  aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${bu.name}`}
                                  onClick={() => toggleUnit(bu.buId)}
                                  className="-ml-1 grid size-8 shrink-0 place-items-center rounded-md text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                                >
                                  {isOpen ? (
                                    <ChevronDown className="size-4" strokeWidth={1.75} aria-hidden="true" />
                                  ) : (
                                    <ChevronRight className="size-4" strokeWidth={1.75} aria-hidden="true" />
                                  )}
                                </button>
                              ) : (
                                <span className="-ml-1 inline-block size-8 shrink-0" aria-hidden="true" />
                              )}
                              <div className="min-w-0 pt-0.5">
                                <p className="font-medium text-ink">
                                  {bu.name}
                                  {!bu.active ? (
                                    <span className="ml-2 text-caption font-normal text-muted">
                                      Archived
                                    </span>
                                  ) : null}
                                </p>
                                <p className="mt-0.5 text-caption text-muted">
                                  {bu.costCenter ? `${bu.costCenter} · ` : ''}
                                  {pluralize(showArchived ? bu.teams.length : activeTeamsCount, 'team')}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="space-y-1.5">
                              <div className="flex items-baseline justify-between gap-2 font-mono-tabular">
                                <span
                                  title={formatUsdSubtitle(bu.monthlySpendUsd, 2) ?? undefined}
                                  className="font-medium text-ink"
                                >
                                  {formatTableMoney(bu.monthlySpendUsd)}
                                </span>
                                {!bu.policy.monthlyUncapped ? (
                                  <span className="text-caption text-muted">
                                    {Math.round(bu.utilizationPct)}%
                                  </span>
                                ) : null}
                              </div>
                              {!bu.policy.monthlyUncapped ? (
                                <BudgetBar
                                  utilizationPct={bu.utilizationPct}
                                  status={bu.status}
                                  alertPct1={bu.policy.alertPct1}
                                  downgradePct={bu.policy.downgradePct}
                                  compact
                                  ariaLabel={`${bu.name}: ${Math.round(bu.utilizationPct)}% of monthly cap used`}
                                />
                              ) : null}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                            {bu.policy.monthlyUncapped ? (
                              <span className="text-muted">No cap</span>
                            ) : (
                              <>
                                <span>{formatCapMoney(bu.effectiveLimitUsd)}</span>
                                {bu.activeTopupUsd > 0 ? (
                                  <span className="mt-0.5 block text-caption text-positive">
                                    +{formatCapMoney(bu.activeTopupUsd)} extra
                                  </span>
                                ) : null}
                              </>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                            <span
                              className={
                                unitLeft.over ? 'font-medium text-status-blocked' : 'text-mid'
                              }
                            >
                              {unitLeft.text}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                            <Link
                              to={{
                                page: 'people',
                                params: { scopeType: 'bu', scopeId: bu.buId },
                              }}
                              className={linkClass}
                            >
                              {bu.userCount.toLocaleString('en-US')}
                            </Link>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3">
                            {unitStatusNote ? (
                              <span className={`text-small font-medium ${unitStatusNote.toneClass}`}>
                                {unitStatusNote.label}
                              </span>
                            ) : null}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              {canManageOrgAndBus ? (
                                <button
                                  type="button"
                                  data-testid={`btn-edit-bu-cap-${bu.buId}`}
                                  onClick={() =>
                                    openScopePolicy(
                                      'bu',
                                      bu.buId,
                                      bu.name,
                                      bu.policy,
                                      bu.monthlySpendUsd,
                                      bu.activeTopupUsd,
                                      primaryOrg.policy.monthlyUncapped
                                        ? null
                                        : primaryOrg.effectiveLimitUsd,
                                    )
                                  }
                                  className="ledger-btn-secondary h-10 sm:h-8 px-2.5 text-small"
                                >
                                  Edit cap
                                </button>
                              ) : null}
                              <MenuButton
                                icon
                                label={`Actions for ${bu.name}`}
                                items={buildUnitMenuItems(bu)}
                                testId={`btn-bu-menu-${bu.buId}`}
                              />
                            </div>
                          </td>
                        </tr>

                        {/* Indented Team rows */}
                        {isOpen
                          ? teams.map((tm) => {
                              const teamLeft = formatLeftMoney(
                                tm.monthlySpendUsd,
                                tm.effectiveLimitUsd,
                                Boolean(tm.policy.monthlyUncapped),
                              );
                              const teamStatusNote = describeAbnormalBudgetStatus(
                                tm.status,
                                tm.policy.alertPct1,
                              );
                              const isExpiredCohort = Boolean(
                                tm.expiresAt && Date.parse(tm.expiresAt) <= Date.now(),
                              );

                              return (
                                <tr
                                  key={tm.teamId}
                                  data-testid={`budget-row-team-${tm.teamId}`}
                                  className="transition-colors hover:bg-surface-hover"
                                >
                                  <td className="py-2.5 pr-3.5 pl-12">
                                    <div className="min-w-0">
                                      <p className="text-body text-ink">
                                        {tm.name}
                                        {!tm.active ? (
                                          <span className="ml-2 text-caption text-muted">
                                            Archived
                                          </span>
                                        ) : null}
                                      </p>
                                      {tm.expiresAt ? (
                                        <p
                                          className={cn(
                                            'mt-0.5 text-caption',
                                            isExpiredCohort ? 'text-status-blocked' : 'text-muted',
                                          )}
                                        >
                                          {isExpiredCohort
                                            ? `Ended ${formatShortDate(tm.expiresAt)}`
                                            : `Ends ${formatShortDate(tm.expiresAt)}`}
                                        </p>
                                      ) : null}
                                    </div>
                                  </td>
                                  <td className="px-3.5 py-2.5">
                                    <div className="space-y-1.5">
                                      <div className="flex items-baseline justify-between gap-2 font-mono-tabular">
                                        <span
                                          title={
                                            formatUsdSubtitle(tm.monthlySpendUsd, 2) ?? undefined
                                          }
                                          className="text-ink"
                                        >
                                          {formatTableMoney(tm.monthlySpendUsd)}
                                        </span>
                                        {!tm.policy.monthlyUncapped ? (
                                          <span className="text-caption text-muted">
                                            {Math.round(tm.utilizationPct)}%
                                          </span>
                                        ) : null}
                                      </div>
                                      {!tm.policy.monthlyUncapped ? (
                                        <BudgetBar
                                          utilizationPct={tm.utilizationPct}
                                          status={tm.status}
                                          alertPct1={tm.policy.alertPct1}
                                          downgradePct={tm.policy.downgradePct}
                                          compact
                                          ariaLabel={`${tm.name}: ${Math.round(tm.utilizationPct)}% of monthly cap used`}
                                        />
                                      ) : null}
                                    </div>
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular text-ink">
                                    {tm.policy.monthlyUncapped ? (
                                      <span className="text-muted">No cap</span>
                                    ) : (
                                      <>
                                        <span>{formatCapMoney(tm.effectiveLimitUsd)}</span>
                                        {tm.activeTopupUsd > 0 ? (
                                          <span className="mt-0.5 block text-caption text-positive">
                                            +{formatCapMoney(tm.activeTopupUsd)} extra
                                          </span>
                                        ) : null}
                                      </>
                                    )}
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular">
                                    <span
                                      className={
                                        teamLeft.over
                                          ? 'font-medium text-status-blocked'
                                          : 'text-mid'
                                      }
                                    >
                                      {teamLeft.text}
                                    </span>
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono-tabular">
                                    <Link
                                      to={{
                                        page: 'people',
                                        params: { scopeType: 'team', scopeId: tm.teamId },
                                      }}
                                      className={linkClass}
                                    >
                                      {tm.userCount.toLocaleString('en-US')}
                                    </Link>
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2.5">
                                    {teamStatusNote ? (
                                      <span
                                        className={`text-small font-medium ${teamStatusNote.toneClass}`}
                                      >
                                        {teamStatusNote.label}
                                      </span>
                                    ) : null}
                                  </td>
                                  <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                                    <div className="inline-flex items-center justify-end gap-1">
                                      {canManageTeamInBu(tm.buId) ? (
                                        <button
                                          type="button"
                                          data-testid={`btn-edit-team-cap-${tm.teamId}`}
                                          onClick={() =>
                                            openScopePolicy(
                                              'team',
                                              tm.teamId,
                                              tm.name,
                                              tm.policy,
                                              tm.monthlySpendUsd,
                                              tm.activeTopupUsd,
                                              bu.policy.monthlyUncapped
                                                ? null
                                                : bu.effectiveLimitUsd,
                                              bu.buId,
                                            )
                                          }
                                          className="ledger-btn-secondary h-10 sm:h-8 px-2.5 text-small"
                                        >
                                          Edit cap
                                        </button>
                                      ) : null}
                                      <MenuButton
                                        icon
                                        label={`Actions for ${tm.name}`}
                                        items={buildTeamMenuItems(tm, bu)}
                                        testId={`btn-team-menu-${tm.teamId}`}
                                      />
                                    </div>
                                  </td>
                                </tr>
                              );
                            })
                          : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {filteredUnitRows.length === 0 ? (
              <div className="border-t border-line px-4">
                <EmptyNote
                  title={
                    hasActiveFilter
                      ? 'No units or teams match these filters'
                      : 'No business units yet'
                  }
                  body={
                    hasActiveFilter
                      ? 'Try a different search or clear your status filter.'
                      : 'Add a business unit to group teams and track monthly caps.'
                  }
                  action={
                    hasActiveFilter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchInput('');
                          setParams({ q: undefined, status: undefined }, { replace: true });
                        }}
                        className="ledger-btn-secondary"
                      >
                        Clear filters
                      </button>
                    ) : canManageOrgAndBus ? (
                      <button
                        type="button"
                        onClick={() =>
                          setEntityDrawer({ kind: 'bu', defaultOrgId: primaryOrg.orgId })
                        }
                        className="ledger-btn-secondary"
                      >
                        Add business unit
                      </button>
                    ) : undefined
                  }
                />
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Drawers & Dialogs */}
      <PolicyDrawer
        target={policyTarget}
        models={models}
        orgTimezone={orgTimezone}
        operatorEmail={email}
        onClose={() => setPolicyTarget(null)}
        onSaved={handleAfterBudgetMutation}
      />

      <CreateEntityDrawer
        state={entityDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        onClose={() => setEntityDrawer(null)}
        onSaved={handleAfterBudgetMutation}
      />

      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={handleAfterBudgetMutation}
      />

      <AssignMembersDrawer
        target={assignTarget}
        isOrgAdmin={isOrgAdmin}
        isBuAdmin={isBuAdmin}
        currentBuId={currentBuId}
        onClose={() => setAssignTarget(null)}
        onAssigned={handleAfterBudgetMutation}
      />

      <TopUpDrawer
        target={topUpTarget}
        userRole={role}
        currentUserId={userId}
        currentBuId={currentBuId}
        onClose={() => setTopUpTarget(null)}
        onCompleted={handleAfterBudgetMutation}
      />

      <BulkApplyCapDrawer
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        onApplied={handleAfterBudgetMutation}
        isTeamManager={isTeamManager}
        userTeamId={userTeamId}
        manageableUnits={manageableUnits}
        manageableTeams={manageableTeams}
      />

      <RebalanceBudgetDialog
        open={rebalanceOpen}
        onClose={() => setRebalanceOpen(false)}
        onApplied={handleAfterBudgetMutation}
        units={businessUnits}
        teams={allTeams}
      />
    </div>
  );
}
