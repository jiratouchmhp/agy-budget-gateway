import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BudgetStatus,
  BulkApplyDailyCapMode,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  PaginatedUsersResponse,
  ScopeType,
  UserRole,
  UserStatus,
} from '@agy/shared';
import {
  Building2,
  Edit3,
  Layers,
  PieChart,
  Plus,
  Search,
  SlidersHorizontal,
  UserPlus,
  Users,
  Zap,
} from 'lucide-react';
import {
  buildUsersExportCsvUrl,
  bulkApplyCap,
  getHierarchy,
  getModels,
  getOpsSettings,
  getPaginatedUsers,
  revokeUser,
  updateUser,
  type BulkApplyCapResponse,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { DownloadIcon, RefreshCwIcon } from '../components/icons/ShadcnIcons';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { BudgetStatusTag, StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDisplayCurrency,
  formatPercent,
  formatRoleLabel,
  formatShortDate,
  formatSpendPrecise,
  formatUsdSubtitle,
  pluralize,
} from '../utils/format';
import { TopUpsPage } from './TopUpsPage';

export type BudgetsTab = 'structure' | 'people' | 'approvals';

interface BudgetsWorkspaceProps {
  initialTab?: BudgetsTab;
  onTabChange?: (tab: BudgetsTab) => void;
  initialStatusFilter?: 'all' | BudgetStatus;
  userRole?: UserRole | null;
  userTeamId?: string | null;
  operatorEmail?: string | null;
  pendingTopupsCount: number;
  onPendingCountChange?: (count: number) => void;
  onInspectUsage?: (scopeType: ScopeType, scopeId: string) => void;
}

/**
 * Unified Budgets & People workspace built for 1,000–50,000+ users:
 * - Structure tab: lightweight Org -> BU -> Team tree (?includeUsers=false, 0 inline users)
 * - People tab: dedicated server-paginated, searchable directory backed by GET /api/v1/users
 * - Approvals tab: clean top-up approval queue & emergency overrides
 */
export function BudgetsWorkspace({
  initialTab = 'structure',
  onTabChange,
  initialStatusFilter = 'all',
  userRole = null,
  userTeamId = null,
  operatorEmail = null,
  pendingTopupsCount,
  onPendingCountChange,
  onInspectUsage,
}: BudgetsWorkspaceProps) {
  const { pushToast } = useToast();
  const isAdmin = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const canEditTeamOrMember = (teamId: string) =>
    isAdmin || (isTeamManager && Boolean(userTeamId) && teamId === userTeamId);

  const [activeTab, setActiveTab] = useState<BudgetsTab>(initialTab);
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const [loadingTree, setLoadingTree] = useState(true);
  const [refreshingTree, setRefreshingTree] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);

  // People Directory server-paginated state
  const [peopleRes, setPeopleRes] = useState<PaginatedUsersResponse | null>(null);
  const [loadingPeople, setLoadingPeople] = useState(false);
  const [peopleSearch, setPeopleSearch] = useState('');
  const [debouncedPeopleQ, setDebouncedPeopleQ] = useState('');
  const [filterBuId, setFilterBuId] = useState('');
  const [filterTeamId, setFilterTeamId] = useState(isTeamManager && userTeamId ? userTeamId : '');
  const [accountStatusFilter, setAccountStatusFilter] = useState<'all' | UserStatus>('active');
  const [budgetFilter, setBudgetFilter] = useState<'all' | BudgetStatus>(initialStatusFilter);
  const [sortBy, setSortBy] = useState<'spend_desc' | 'utilization_desc' | 'requests_desc' | 'name_asc'>('spend_desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<
    PaginatedUsersResponse['items'][number] | null
  >(null);
  const peopleAbortRef = useRef<AbortController | null>(null);

  // Drawers
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);

  // Bulk Apply Cap Drawer (BUD-06: 3-state dailyCapMode + dryRun Preview Impact)
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkTargetType, setBulkTargetType] = useState<'users_in_team' | 'users_in_bu'>(
    'users_in_team',
  );
  const [bulkParentId, setBulkParentId] = useState(isTeamManager && userTeamId ? userTeamId : '');
  const [bulkMonthlyUsd, setBulkMonthlyUsd] = useState('250');
  const [bulkMonthlyUncapped, setBulkMonthlyUncapped] = useState(false);
  const [bulkDailyCapMode, setBulkDailyCapMode] = useState<BulkApplyDailyCapMode>('keep');
  const [bulkDailyUsd, setBulkDailyUsd] = useState('35');
  const [bulkPreview, setBulkPreview] = useState<BulkApplyCapResponse | null>(null);
  const [bulkPreviewing, setBulkPreviewing] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);

  function selectBudgetsTab(next: BudgetsTab) {
    setActiveTab(next);
    onTabChange?.(next);
  }

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (initialStatusFilter !== 'all') {
      setBudgetFilter(initialStatusFilter);
      setActiveTab('people');
    }
  }, [initialStatusFilter]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedPeopleQ(peopleSearch.trim());
      setPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [peopleSearch]);

  const loadStructure = useCallback(async (silent = false) => {
    if (silent) setRefreshingTree(true);
    else setLoadingTree(true);
    setTreeError(null);
    try {
      const [h, m, ops] = await Promise.all([
        getHierarchy({ includeUsers: false }),
        getModels().catch(() => []),
        getOpsSettings().catch(() => null),
      ]);
      setTree(h);
      setModels(m);
      if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
    } catch (err) {
      setTreeError(err instanceof Error ? err.message : 'Failed to load budget structure');
    } finally {
      setLoadingTree(false);
      setRefreshingTree(false);
    }
  }, []);

  const loadPeople = useCallback(async () => {
    peopleAbortRef.current?.abort();
    const controller = new AbortController();
    peopleAbortRef.current = controller;
    setLoadingPeople(true);
    try {
      const res = await getPaginatedUsers(
        {
          q: debouncedPeopleQ || undefined,
          buId: filterBuId || undefined,
          teamId: filterTeamId || undefined,
          userStatus: accountStatusFilter === 'all' ? undefined : accountStatusFilter,
          budgetStatus: budgetFilter === 'all' ? undefined : budgetFilter,
          sortBy,
          page,
          pageSize,
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setPeopleRes(res);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
      pushToast({
        variant: 'error',
        title: 'Failed to load directory',
        description: err instanceof Error ? err.message : 'Unable to query users',
      });
    } finally {
      if (!controller.signal.aborted) setLoadingPeople(false);
    }
  }, [
    debouncedPeopleQ,
    filterBuId,
    filterTeamId,
    accountStatusFilter,
    budgetFilter,
    sortBy,
    page,
    pageSize,
    pushToast,
  ]);

  useEffect(() => {
    void loadStructure(false);
  }, [loadStructure]);

  useEffect(() => {
    if (activeTab === 'people') {
      void loadPeople();
    }
    return () => {
      peopleAbortRef.current?.abort();
    };
  }, [activeTab, loadPeople]);

  const primaryOrg = tree?.organizations[0] ?? null;
  const businessUnits = useMemo(() => primaryOrg?.businessUnits ?? [], [primaryOrg]);
  const allTeams = useMemo(
    () =>
      businessUnits.flatMap((bu) =>
        bu.teams.map((t) => ({ ...t, buName: bu.name })),
      ),
    [businessUnits],
  );
  const filteredTeamOptions = useMemo(
    () =>
      filterBuId
        ? allTeams.filter((t) => t.buId === filterBuId)
        : allTeams,
    [allTeams, filterBuId],
  );

  async function handleConfirmOffboard(user: PaginatedUsersResponse['items'][number]) {
    setBusyUserId(user.userId);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Offboarded & keys revoked from Budgets -> People',
        offboard: true,
      });
      pushToast({
        variant: 'warning',
        title: `Offboarded ${user.displayName}`,
        description: `Revoked ${pluralize(res.revokedKeysCount, 'active key')}.`,
      });
      setConfirmOffboardUser(null);
      await Promise.all([loadPeople(), loadStructure(true)]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Offboard failed',
        description: err instanceof Error ? err.message : 'Unable to offboard user',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleReactivateUser(user: PaginatedUsersResponse['items'][number]) {
    setBusyUserId(user.userId);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({ variant: 'success', title: `Reactivated ${user.displayName}` });
      await Promise.all([loadPeople(), loadStructure(true)]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Reactivation failed',
        description: err instanceof Error ? err.message : 'Unable to update user',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  function openBulkApply() {
    setBulkError(null);
    setBulkPreview(null);
    setBulkDailyCapMode('keep');
    if (isTeamManager && userTeamId) {
      setBulkTargetType('users_in_team');
      setBulkParentId(userTeamId);
    } else if (filterTeamId) {
      setBulkTargetType('users_in_team');
      setBulkParentId(filterTeamId);
    } else if (filterBuId) {
      setBulkTargetType('users_in_bu');
      setBulkParentId(filterBuId);
    } else if (allTeams[0]) {
      setBulkTargetType('users_in_team');
      setBulkParentId(allTeams[0].teamId);
    } else if (businessUnits[0]) {
      setBulkTargetType('users_in_bu');
      setBulkParentId(businessUnits[0].buId);
    }
    setBulkOpen(true);
  }

  function validateBulkInput(): {
    monthlyNum: number;
    dailyNum: number | null | undefined;
  } | null {
    if (!bulkParentId) {
      setBulkError('Select a target Business Unit or Team.');
      return null;
    }
    const monthlyNum = bulkMonthlyUncapped ? 0 : Number(bulkMonthlyUsd);
    if (!bulkMonthlyUncapped && (!Number.isFinite(monthlyNum) || monthlyNum < 0)) {
      setBulkError('Monthly cap must be 0 or greater.');
      return null;
    }
    let dailyNum: number | null | undefined = undefined;
    if (bulkDailyCapMode === 'set') {
      const parsedDaily = Number(bulkDailyUsd);
      if (bulkDailyUsd.trim() === '' || !Number.isFinite(parsedDaily) || parsedDaily < 0) {
        setBulkError('Enter a valid non-negative daily cap when "Set cap" is selected.');
        return null;
      }
      dailyNum = parsedDaily;
    } else if (bulkDailyCapMode === 'remove') {
      dailyNum = null;
    }
    return { monthlyNum, dailyNum };
  }

  async function handleBulkPreviewImpact() {
    const validated = validateBulkInput();
    if (!validated) return;
    setBulkPreviewing(true);
    setBulkError(null);
    try {
      const preview = await bulkApplyCap({
        ...(bulkTargetType === 'users_in_team'
          ? { teamId: bulkParentId }
          : { buId: bulkParentId }),
        monthlyUsdLimit: validated.monthlyNum,
        monthlyUncapped: bulkMonthlyUncapped,
        dailyCapMode: bulkDailyCapMode,
        ...(bulkDailyCapMode === 'set' ? { dailyUsdLimit: validated.dailyNum } : {}),
        dryRun: true,
      });
      setBulkPreview(preview);
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : 'Preview impact failed');
    } finally {
      setBulkPreviewing(false);
    }
  }

  async function handleBulkApplySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!bulkPreview) {
      await handleBulkPreviewImpact();
      return;
    }
    const validated = validateBulkInput();
    if (!validated) return;

    setBulkSaving(true);
    setBulkError(null);
    try {
      const res = await bulkApplyCap({
        ...(bulkTargetType === 'users_in_team'
          ? { teamId: bulkParentId }
          : { buId: bulkParentId }),
        monthlyUsdLimit: validated.monthlyNum,
        monthlyUncapped: bulkMonthlyUncapped,
        dailyCapMode: bulkDailyCapMode,
        ...(bulkDailyCapMode === 'set' ? { dailyUsdLimit: validated.dailyNum } : {}),
        dryRun: false,
      });
      pushToast({
        variant: 'success',
        title: `Updated ${pluralize(res.updatedCount, 'policy', 'policies')}`,
        description: bulkMonthlyUncapped
          ? `Set uncapped user policy across ${bulkParentId} and synced Redis.`
          : `Applied $${validated.monthlyNum}/mo (daily: ${bulkDailyCapMode}) across ${bulkParentId} and synced Redis.`,
      });
      setBulkOpen(false);
      setBulkPreview(null);
      await Promise.all([
        loadStructure(true),
        activeTab === 'people' ? loadPeople() : Promise.resolve(),
      ]);
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : 'Bulk apply failed');
    } finally {
      setBulkSaving(false);
    }
  }

  return (
    <div className="space-y-5" data-testid="budgets-workspace">
      {/* Pocket Studio Page Header + Clean Sub-Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            Budgets
          </h1>

          <div
            role="tablist"
            aria-label="Budgets section"
            className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg bg-well p-0.5 text-[13px]"
          >
            <button
              type="button"
              id="budgets-tab-structure"
              role="tab"
              aria-selected={activeTab === 'structure'}
              onClick={() => selectBudgetsTab('structure')}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                activeTab === 'structure'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Structure
            </button>
            <button
              type="button"
              id="budgets-tab-people"
              role="tab"
              aria-selected={activeTab === 'people'}
              onClick={() => selectBudgetsTab('people')}
              className={cn(
                'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                activeTab === 'people'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              <span>People</span>
              {tree ? (
                <span
                  title={`${tree.totals.activeUsers.toLocaleString('en-US')} active · ${tree.totals.totalUsers.toLocaleString('en-US')} total`}
                  className="font-mono-tabular text-[11.5px] text-muted"
                >
                  {tree.totals.activeUsers.toLocaleString('en-US')}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              id="budgets-tab-approvals"
              role="tab"
              aria-selected={activeTab === 'approvals'}
              onClick={() => selectBudgetsTab('approvals')}
              className={cn(
                'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1 font-medium transition-colors',
                activeTab === 'approvals'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              <span>Approvals</span>
              {pendingTopupsCount > 0 ? (
                <span className="font-mono-tabular text-[11.5px] text-status-alert">
                  {pendingTopupsCount}
                </span>
              ) : null}
            </button>
          </div>
        </div>

        {/* Contextual Primary Actions */}
        {activeTab === 'structure' && primaryOrg ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadStructure(true)}
              disabled={refreshingTree}
              aria-label="Refresh structure"
              className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <RefreshCwIcon size={14} spinning={refreshingTree} />
            </button>
            {isAdmin || isTeamManager ? (
              <button
                type="button"
                id="btn-bulk-apply-cap"
                onClick={openBulkApply}
                className="ledger-btn-secondary h-9 text-[13px]"
              >
                <Layers className="size-3.5" strokeWidth={1.75} />
                Bulk Apply Cap
              </button>
            ) : null}
            {isAdmin ? (
              <>
                <button
                  type="button"
                  onClick={() =>
                    setEntityDrawer({ kind: 'bu', defaultOrgId: primaryOrg.orgId })
                  }
                  className="ledger-btn-secondary h-9 text-[13px]"
                >
                  <Plus className="size-3.5" strokeWidth={2} />
                  Business Unit
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setEntityDrawer({
                      kind: 'team',
                      defaultOrgId: primaryOrg.orgId,
                      defaultBuId: businessUnits[0]?.buId,
                    })
                  }
                  className="ledger-btn-primary h-9 text-[13px]"
                >
                  <Plus className="size-3.5" strokeWidth={2} />
                  New Team
                </button>
              </>
            ) : null}
          </div>
        ) : activeTab === 'people' && (isAdmin || isTeamManager) && primaryOrg ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={openBulkApply}
              className="ledger-btn-secondary h-9 text-[13px]"
            >
              <Layers className="size-3.5" strokeWidth={1.75} />
              Bulk Apply Cap
            </button>
            {isAdmin && allTeams.length > 0 ? (
              <button
                type="button"
                onClick={() =>
                  setEntityDrawer({
                    kind: 'user',
                    defaultOrgId: primaryOrg.orgId,
                    defaultBuId: filterBuId || businessUnits[0]?.buId,
                    defaultTeamId: filterTeamId || allTeams[0]?.teamId,
                  })
                }
                className="ledger-btn-primary h-9 text-[13px]"
              >
                <UserPlus className="size-3.5" strokeWidth={2} />
                Add Person
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* TAB 1: Organization -> Business Units -> Teams Structure (O(1) at 50,000+ users) */}
      {activeTab === 'structure' ? (
        loadingTree && !tree ? (
          <LoadingLedger rows={4} />
        ) : treeError && !tree ? (
          <ErrorBanner message={treeError} onRetry={() => void loadStructure(false)} />
        ) : primaryOrg ? (
          <div className="space-y-5" data-testid="hierarchy-page">
            {/* Organization Ceiling Hero Card */}
            <section className="ledger-surface p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <Building2 className="size-4 text-plot" strokeWidth={1.75} />
                    <h2 className="text-[17px] font-semibold text-ink">{primaryOrg.name}</h2>
                    <BudgetStatusTag status={primaryOrg.status} />
                  </div>
                  <p className="mt-1 text-[13px] text-mid">
                    {pluralize(primaryOrg.buCount, 'business unit')} ·{' '}
                    {pluralize(primaryOrg.teamCount, 'team')} ·{' '}
                    {tree && tree.totals.activeUsers !== primaryOrg.userCount
                      ? `${tree.totals.activeUsers.toLocaleString('en-US')} active · ${primaryOrg.userCount.toLocaleString('en-US')} total`
                      : pluralize(primaryOrg.userCount, 'provisioned person', 'provisioned people')}
                  </p>
                  {(() => {
                    const allocatedBuUsd = businessUnits.reduce(
                      (acc, b) => acc + (b.policy.monthlyUncapped ? 0 : b.effectiveLimitUsd),
                      0,
                    );
                    const hasUncappedBu = businessUnits.some((b) => b.policy.monthlyUncapped);
                    const overAllocated =
                      !primaryOrg.policy.monthlyUncapped &&
                      primaryOrg.effectiveLimitUsd > 0 &&
                      allocatedBuUsd > primaryOrg.effectiveLimitUsd;
                    return (
                      <p className="mt-1.5 flex flex-wrap items-center gap-2 font-mono-tabular text-[11.5px] text-muted">
                        <span>
                          Allocated across BUs: {formatCurrency(allocatedBuUsd, 0)}
                          {!primaryOrg.policy.monthlyUncapped
                            ? ` / ${formatCurrency(primaryOrg.effectiveLimitUsd, 0)}`
                            : ''}
                          {hasUncappedBu ? ' (+ uncapped BU)' : ''}
                        </span>
                        {overAllocated ? (
                          <span className="rounded bg-status-alert-bg px-1.5 py-0.5 text-[10.5px] font-semibold text-status-alert">
                            Over-allocated by{' '}
                            {formatCurrency(allocatedBuUsd - primaryOrg.effectiveLimitUsd, 0)}
                          </span>
                        ) : null}
                      </p>
                    );
                  })()}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div className="text-right font-mono-tabular">
                    <p
                      title={formatUsdSubtitle(primaryOrg.monthlySpendUsd, 2) ?? undefined}
                      className="text-[24px] leading-7 font-bold text-ink"
                    >
                      {formatDisplayCurrency(primaryOrg.monthlySpendUsd)}
                    </p>
                    <p className="text-[12px] text-muted">
                      {primaryOrg.policy.monthlyUncapped ? (
                        <span className="font-medium text-mid">Uncapped monthly ceiling</span>
                      ) : (
                        <>
                          of {formatDisplayCurrency(primaryOrg.effectiveLimitUsd, { decimals: 0 })}{' '}
                          monthly cap ({formatPercent(primaryOrg.utilizationPct)})
                        </>
                      )}
                    </p>
                  </div>
                  {isAdmin ? (
                    <button
                      type="button"
                      onClick={() =>
                        setPolicyTarget({
                          scopeType: 'org',
                          scopeId: primaryOrg.orgId,
                          scopeName: primaryOrg.name,
                          policy: primaryOrg.policy,
                          monthlySpendUsd: primaryOrg.monthlySpendUsd,
                          activeTopupUsd: primaryOrg.activeTopupUsd,
                        })
                      }
                      className="ledger-btn-secondary h-9 text-[12.5px]"
                    >
                      <SlidersHorizontal className="size-3.5" strokeWidth={1.75} />
                      Edit cap
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="mt-4">
                {primaryOrg.policy.monthlyUncapped ? (
                  <div
                    aria-label="Uncapped monthly budget"
                    className="h-2.5 w-full rounded-full bg-well"
                  />
                ) : (
                  <BudgetBar
                    utilizationPct={primaryOrg.utilizationPct}
                    status={primaryOrg.status}
                    alertPct1={primaryOrg.policy.alertPct1}
                    alertPct2={primaryOrg.policy.alertPct2}
                    downgradePct={primaryOrg.policy.downgradePct}
                    hardStopPct={primaryOrg.policy.hardStopPct}
                    showTickLabels
                  />
                )}
              </div>
            </section>

            {/* Business Units & Teams Visual Grid */}
            <div className="space-y-4">
              {businessUnits.map((bu) => (
                <section key={bu.buId} className="ledger-surface overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-6 py-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[15.5px] font-semibold text-ink">{bu.name}</h3>
                        <BudgetStatusTag status={bu.status} />
                        {bu.costCenter ? (
                          <span className="font-mono-tabular text-[11.5px] text-muted">
                            {bu.costCenter}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 flex flex-wrap items-center gap-2 text-[12.5px] text-mid">
                        <span>
                          {pluralize(bu.teamCount, 'team')} ·{' '}
                          {pluralize(bu.userCount, 'person', 'people')}
                        </span>
                        {(() => {
                          const teamCapSum = bu.teams.reduce(
                            (acc, t) => acc + (t.policy.monthlyUncapped ? 0 : t.effectiveLimitUsd),
                            0,
                          );
                          const overBu =
                            !bu.policy.monthlyUncapped &&
                            bu.effectiveLimitUsd > 0 &&
                            teamCapSum > bu.effectiveLimitUsd;
                          return (
                            <>
                              <span className="font-mono-tabular text-[11.5px] text-muted">
                                · Team caps {formatCurrency(teamCapSum, 0)}
                              </span>
                              {overBu ? (
                                <span className="rounded bg-status-alert-bg px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-status-alert">
                                  +{formatCurrency(teamCapSum - bu.effectiveLimitUsd, 0)} over BU cap
                                </span>
                              ) : null}
                            </>
                          );
                        })()}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-4">
                      <div className="w-44">
                        <div className="flex justify-between font-mono-tabular text-[12px]">
                          <span
                            title={formatUsdSubtitle(bu.monthlySpendUsd, 2) ?? undefined}
                            className="font-semibold text-ink"
                          >
                            {formatSpendPrecise(bu.monthlySpendUsd)}
                          </span>
                          <span className="text-muted">
                            {bu.policy.monthlyUncapped
                              ? 'Uncapped'
                              : `/ ${formatDisplayCurrency(bu.effectiveLimitUsd, { decimals: 0 })}`}
                          </span>
                        </div>
                        {bu.policy.monthlyUncapped ? (
                          <div
                            aria-label="Uncapped monthly budget"
                            className="mt-1 h-2 w-full rounded-full bg-well"
                          />
                        ) : (
                          <BudgetBar
                            utilizationPct={bu.utilizationPct}
                            status={bu.status}
                            compact
                            className="mt-1"
                          />
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        {onInspectUsage && !isTeamManager ? (
                          <button
                            type="button"
                            onClick={() => onInspectUsage('bu', bu.buId)}
                            className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                          >
                            <PieChart className="size-3.5 text-plot" strokeWidth={1.75} />
                            Usage
                          </button>
                        ) : null}
                        {isAdmin ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setEntityDrawer({ kind: 'edit-bu', bu })}
                              className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setPolicyTarget({
                                  scopeType: 'bu',
                                  scopeId: bu.buId,
                                  scopeName: bu.name,
                                  policy: bu.policy,
                                  monthlySpendUsd: bu.monthlySpendUsd,
                                  activeTopupUsd: bu.activeTopupUsd,
                                  parentLimitUsd: primaryOrg.policy.monthlyUncapped
                                    ? null
                                    : primaryOrg.effectiveLimitUsd,
                                })
                              }
                              className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                            >
                              <Edit3 className="size-3.5" strokeWidth={1.75} />
                              Cap
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {/* Teams inside BU */}
                  {bu.teams.length === 0 ? (
                    <p className="px-6 py-5 text-[13px] text-muted">No teams in this business unit.</p>
                  ) : (
                    <div className="divide-y divide-line">
                      {bu.teams.map((tm) => {
                        const isExpiredCohort = Boolean(
                          tm.expiresAt && Date.parse(tm.expiresAt) <= Date.now(),
                        );
                        return (
                        <div
                          key={tm.teamId}
                          className="flex flex-wrap items-center justify-between gap-4 px-6 py-3.5 transition-colors hover:bg-surface-hover"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <Users className="size-3.5 text-muted" strokeWidth={1.75} />
                              <span className="text-[14px] font-medium text-ink">{tm.name}</span>
                              <BudgetStatusTag status={tm.status} />
                              {tm.expiresAt ? (
                                <StatusTag
                                  label={
                                    isExpiredCohort
                                      ? `Expired ${formatShortDate(tm.expiresAt)}`
                                      : `Expires ${formatShortDate(tm.expiresAt)}`
                                  }
                                  tone={isExpiredCohort ? 'blocked' : 'neutral'}
                                  mono
                                />
                              ) : null}
                            </div>
                            <p className="mt-0.5 text-[12px] text-muted">
                              {pluralize(tm.userCount, 'person', 'people')} · Lead {tm.managerEmail}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-4">
                            <div className="w-40">
                              <div className="flex justify-between font-mono-tabular text-[11.5px]">
                                <span
                                  title={formatUsdSubtitle(tm.monthlySpendUsd, 2) ?? undefined}
                                  className="font-medium text-ink"
                                >
                                  {formatSpendPrecise(tm.monthlySpendUsd)}
                                </span>
                                <span className="text-muted">
                                  {tm.policy.monthlyUncapped
                                    ? 'Uncapped'
                                    : `/ ${formatDisplayCurrency(tm.effectiveLimitUsd, { decimals: 0 })}`}
                                </span>
                              </div>
                              {tm.policy.monthlyUncapped ? (
                                <div
                                  aria-label="Uncapped monthly budget"
                                  className="mt-1 h-2 w-full rounded-full bg-well"
                                />
                              ) : (
                                <BudgetBar
                                  utilizationPct={tm.utilizationPct}
                                  status={tm.status}
                                  compact
                                  className="mt-1"
                                />
                              )}
                            </div>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setFilterBuId(bu.buId);
                                  setFilterTeamId(tm.teamId);
                                  setPage(1);
                                  selectBudgetsTab('people');
                                }}
                                className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                              >
                                People ({tm.userCount.toLocaleString('en-US')})
                              </button>
                              {onInspectUsage && canEditTeamOrMember(tm.teamId) ? (
                                <button
                                  type="button"
                                  onClick={() => onInspectUsage('team', tm.teamId)}
                                  className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                                >
                                  Usage
                                </button>
                              ) : null}
                              {canEditTeamOrMember(tm.teamId) ? (
                                <>
                                  {isAdmin ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setEntityDrawer({ kind: 'edit-team', team: tm })
                                      }
                                      className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                                    >
                                      Edit
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPolicyTarget({
                                        scopeType: 'team',
                                        scopeId: tm.teamId,
                                        scopeName: tm.name,
                                        policy: tm.policy,
                                        monthlySpendUsd: tm.monthlySpendUsd,
                                        activeTopupUsd: tm.activeTopupUsd,
                                        parentLimitUsd: bu.policy.monthlyUncapped
                                          ? null
                                          : bu.effectiveLimitUsd,
                                      })
                                    }
                                    className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                                  >
                                    Cap
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setTopUpTarget({
                                        mode: isAdmin ? 'emergency' : 'request',
                                        scopeType: 'team',
                                        scopeId: tm.teamId,
                                        scopeName: tm.name,
                                      })
                                    }
                                    className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                                  >
                                    <Zap className="size-3 text-plot" strokeWidth={1.75} />
                                    Top-up
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              ))}
            </div>
          </div>
        ) : null
      ) : activeTab === 'people' ? (
        /* TAB 2: Server-Paginated 1,000–50,000+ People Directory */
        <section className="ledger-surface overflow-hidden" data-testid="people-directory">
          {/* Facet Status Chips & Search Toolbar */}
          <div className="space-y-3 border-b border-line px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
                {/* Account Status Segmented Filter (defaults to Active) */}
                <div
                  role="group"
                  aria-label="Filter by account status"
                  data-testid="people-account-status-filter"
                  className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg bg-well p-0.5 text-[12.5px]"
                >
                  {(
                    [
                      ['active', 'Active', peopleRes?.facets.active ?? tree?.totals.activeUsers],
                      [
                        'suspended',
                        'Suspended',
                        peopleRes?.facets.suspended ?? tree?.totals.suspendedUsers,
                      ],
                      [
                        'offboarded',
                        'Offboarded',
                        peopleRes?.facets.offboarded ?? tree?.totals.offboardedUsers,
                      ],
                      ['all', 'All', peopleRes?.facets.total ?? tree?.totals.totalUsers],
                    ] as const
                  ).map(([id, label, count]) => (
                    <button
                      key={id}
                      type="button"
                      data-testid={`people-account-status-${id}`}
                      aria-pressed={accountStatusFilter === id}
                      onClick={() => {
                        setAccountStatusFilter(id);
                        setPage(1);
                      }}
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition-colors',
                        accountStatusFilter === id
                          ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                          : 'text-mid hover:text-ink',
                      )}
                    >
                      <span>{label}</span>
                      {count !== undefined ? (
                        <span className="font-mono-tabular text-[11px] text-muted">
                          {count.toLocaleString('en-US')}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>

                <span aria-hidden="true" className="hidden h-4 w-px bg-line sm:inline-block" />

                {/* Budget Guardrail Status Filter */}
                <div
                  role="group"
                  aria-label="Filter by budget status"
                  className="inline-flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
                >
                  {(
                    [
                      ['all', 'All caps', undefined],
                      ['healthy', 'Healthy', peopleRes?.facets.healthy],
                      ['alert', 'Alert', peopleRes?.facets.alert],
                      ['downgraded', 'Downgraded', peopleRes?.facets.downgraded],
                      ['blocked', 'Blocked', peopleRes?.facets.blocked],
                    ] as const
                  ).map(([id, label, count]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={budgetFilter === id}
                      onClick={() => {
                        setBudgetFilter(id);
                        setPage(1);
                      }}
                      className={cn(
                        'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[12.5px] font-medium transition-colors',
                        budgetFilter === id
                          ? 'bg-well text-ink'
                          : 'text-mid hover:bg-well/50 hover:text-ink',
                      )}
                    >
                      <span>{label}</span>
                      {count !== undefined ? (
                        <span className="font-mono-tabular text-[11.5px] text-muted">
                          {count.toLocaleString('en-US')}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <a
                  href={buildUsersExportCsvUrl({
                    q: debouncedPeopleQ || undefined,
                    buId: filterBuId || undefined,
                    teamId: filterTeamId || undefined,
                    userStatus: accountStatusFilter === 'all' ? undefined : accountStatusFilter,
                    budgetStatus: budgetFilter === 'all' ? undefined : budgetFilter,
                    sortBy,
                  })}
                  download
                  id="people-export-csv-btn"
                  data-testid="people-export-csv-btn"
                  className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                >
                  <DownloadIcon size={13} />
                  CSV
                </a>
                <button
                  type="button"
                  onClick={() => void loadPeople()}
                  disabled={loadingPeople}
                  aria-label="Refresh people"
                  className="grid size-8 place-items-center rounded-lg border border-line bg-card text-mid hover:bg-well hover:text-ink"
                >
                  <RefreshCwIcon size={14} spinning={loadingPeople} />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative min-w-[240px] flex-1">
                <Search
                  className="pointer-events-none absolute top-2.5 left-3 size-3.5 text-muted"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  id="people-search-input"
                  aria-label="Search people by name, email, or team"
                  value={peopleSearch}
                  onChange={(e) => setPeopleSearch(e.target.value)}
                  placeholder="Search across all users by name, email, or team…"
                  className="h-9 w-full rounded-lg border border-line bg-paper pr-3 pl-9 text-[13px] text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
                />
              </div>

              {!isTeamManager ? (
                <select
                  aria-label="Filter business unit"
                  value={filterBuId}
                  onChange={(e) => {
                    setFilterBuId(e.target.value);
                    setFilterTeamId('');
                    setPage(1);
                  }}
                  className="h-9 rounded-lg border border-line bg-card px-3 text-[13px] text-ink focus:border-plot focus:outline-none"
                >
                  <option value="">All units</option>
                  {businessUnits.map((b) => (
                    <option key={b.buId} value={b.buId}>
                      {b.name}
                    </option>
                  ))}
                </select>
              ) : null}

              {!isTeamManager ? (
                <select
                  aria-label="Filter team"
                  value={filterTeamId}
                  onChange={(e) => {
                    setFilterTeamId(e.target.value);
                    setPage(1);
                  }}
                  className="h-9 rounded-lg border border-line bg-card px-3 text-[13px] text-ink focus:border-plot focus:outline-none"
                >
                  <option value="">All teams</option>
                  {filteredTeamOptions.map((t) => (
                    <option key={t.teamId} value={t.teamId}>
                      {t.name}
                    </option>
                  ))}
                </select>
              ) : null}

              <select
                aria-label="Sort people"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as typeof sortBy);
                  setPage(1);
                }}
                className="h-9 rounded-lg border border-line bg-card px-3 text-[13px] text-ink focus:border-plot focus:outline-none"
              >
                <option value="spend_desc">Highest spend</option>
                <option value="utilization_desc">Highest utilization</option>
                <option value="requests_desc">Most requests</option>
                <option value="name_asc">Name A–Z</option>
              </select>
            </div>
          </div>

          {loadingPeople && !peopleRes ? (
            <div className="p-6">
              <LoadingLedger rows={6} />
            </div>
          ) : !peopleRes || peopleRes.items.length === 0 ? (
            <EmptyState
              title="No matching users"
              description="Try clearing your search or status filter."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[960px] border-collapse text-left text-[12.5px]">
                  <thead>
                    <tr>
                      <th className="ledger-th">Person</th>
                      <th className="ledger-th">Team / Unit</th>
                      <th className="ledger-th">Role</th>
                      <th className="ledger-th text-right">MTD Spend</th>
                      <th className="ledger-th w-40">Monthly Cap</th>
                      <th className="ledger-th">Status</th>
                      <th className="ledger-th text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {peopleRes.items.map((u) => {
                      const canEdit = canEditTeamOrMember(u.teamId);
                      return (
                        <tr key={u.userId} className="transition-colors hover:bg-surface-hover">
                          <td className="px-3.5 py-3">
                            <p className="font-medium text-ink">{u.displayName}</p>
                            <p
                              title={u.email}
                              className="max-w-[230px] truncate font-mono-tabular text-[11px] text-muted"
                            >
                              {u.email}
                            </p>
                          </td>
                          <td className="px-3.5 py-3">
                            <p className="text-ink">{u.teamName}</p>
                            <p className="text-[11px] text-muted">{u.buName}</p>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-mid">
                            {formatRoleLabel(u.role)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                            <p
                              title={formatUsdSubtitle(u.monthlySpendUsd, 2) ?? undefined}
                              className="font-semibold text-ink"
                            >
                              {formatDisplayCurrency(u.monthlySpendUsd)}
                            </p>
                            <p className="text-[11px] text-muted">
                              {u.requestCount.toLocaleString('en-US')} reqs
                            </p>
                          </td>
                          <td className="px-3.5 py-3">
                            {u.monthlyUncapped || u.policy.monthlyUncapped ? (
                              <>
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span className="font-medium text-mid">Uncapped</span>
                                  <span className="text-muted">No cap</span>
                                </div>
                                <div
                                  aria-label="Uncapped monthly budget"
                                  className="mt-1 h-2 w-full rounded-full bg-well"
                                />
                              </>
                            ) : (
                              <>
                                <div className="flex justify-between font-mono-tabular text-[11px]">
                                  <span className="text-muted">
                                    {formatDisplayCurrency(u.effectiveLimitUsd, { decimals: 0 })}
                                  </span>
                                  <span className="font-medium text-ink">
                                    {formatPercent(u.utilizationPct)}
                                  </span>
                                </div>
                                <BudgetBar
                                  utilizationPct={u.utilizationPct}
                                  status={u.status}
                                  compact
                                  className="mt-1"
                                />
                              </>
                            )}
                          </td>
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1">
                              {u.userStatus === 'active' ? (
                                <>
                                  <BudgetStatusTag status={u.effectiveStatus ?? u.status} />
                                  {u.limitingScope &&
                                  u.limitingScope !== 'user_monthly' &&
                                  u.limitingScope !== 'user_daily' &&
                                  (u.effectiveStatus === 'blocked' ||
                                    u.effectiveStatus === 'downgraded') ? (
                                    <StatusTag
                                      label={`${u.effectiveStatus === 'blocked' ? 'Blocked' : 'Downgraded'} by ${u.limitingScope.toUpperCase()} cap`}
                                      tone={
                                        u.effectiveStatus === 'blocked' ? 'blocked' : 'downgraded'
                                      }
                                    />
                                  ) : null}
                                </>
                              ) : (
                                <UserStatusTag status={u.userStatus} />
                              )}
                            </div>
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-3 text-right">
                            <div className="inline-flex items-center gap-1 whitespace-nowrap">
                              {onInspectUsage ? (
                                <button
                                  type="button"
                                  onClick={() => onInspectUsage('user', u.userId)}
                                  className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-plot hover:bg-accent-subtle"
                                >
                                  Usage
                                </button>
                              ) : null}
                              {canEdit ? (
                                <>
                                  {isAdmin ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setEntityDrawer({ kind: 'edit-user', user: u })
                                      }
                                      className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid hover:bg-well hover:text-ink"
                                    >
                                      Edit
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const parentTeam = allTeams.find((t) => t.teamId === u.teamId);
                                      setPolicyTarget({
                                        scopeType: 'user',
                                        scopeId: u.userId,
                                        scopeName: u.displayName,
                                        policy: u.policy,
                                        monthlySpendUsd: u.monthlySpendUsd,
                                        activeTopupUsd: u.activeTopupUsd,
                                        parentLimitUsd: parentTeam?.policy.monthlyUncapped
                                          ? null
                                          : (parentTeam?.effectiveLimitUsd ?? null),
                                      });
                                    }}
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid hover:bg-well hover:text-ink"
                                  >
                                    Cap
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setTopUpTarget({
                                        mode: isAdmin ? 'emergency' : 'request',
                                        scopeType: 'user',
                                        scopeId: u.userId,
                                        scopeName: u.displayName,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid hover:bg-well hover:text-ink"
                                  >
                                    Top-up
                                  </button>
                                  {isAdmin ? (
                                    u.userStatus === 'active' ? (
                                      <button
                                        type="button"
                                        disabled={busyUserId === u.userId}
                                        onClick={() => setConfirmOffboardUser(u)}
                                        className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-status-blocked hover:bg-status-blocked-bg disabled:opacity-45"
                                      >
                                        Offboard
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={busyUserId === u.userId}
                                        onClick={() => void handleReactivateUser(u)}
                                        className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-positive hover:bg-positive-soft disabled:opacity-45"
                                      >
                                        Reactivate
                                      </button>
                                    )
                                  ) : null}
                                </>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <PaginationBar
                page={peopleRes.page}
                pageSize={peopleRes.pageSize}
                total={peopleRes.total}
                totalPages={peopleRes.totalPages}
                itemLabel="people"
                onPageChange={setPage}
                onPageSizeChange={(sz) => {
                  setPageSize(sz);
                  setPage(1);
                }}
              />
            </>
          )}
        </section>
      ) : (
        /* TAB 3: Top-Up Approvals Queue */
        <TopUpsPage
          operatorEmail={operatorEmail}
          userRole={userRole}
          userTeamId={userTeamId}
          onPendingCountChange={onPendingCountChange}
          onDecided={() => {
            void loadStructure(true);
            if (peopleRes) void loadPeople();
          }}
        />
      )}

      {/* Drawers */}
      <PolicyDrawer
        target={policyTarget}
        models={models}
        orgTimezone={orgTimezone}
        operatorEmail={operatorEmail}
        onClose={() => setPolicyTarget(null)}
        onSaved={() => {
          void loadStructure(true);
          if (activeTab === 'people') void loadPeople();
        }}
      />

      <CreateEntityDrawer
        state={entityDrawer}
        organizations={tree?.organizations ?? []}
        actorRole={userRole}
        onClose={() => setEntityDrawer(null)}
        onSaved={() => {
          void loadStructure(true);
          if (activeTab === 'people') void loadPeople();
        }}
      />

      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => {
          void loadStructure(true);
          if (activeTab === 'people') void loadPeople();
        }}
      />

      {/* Bulk Apply Budget Policy Drawer (BUD-06: 3-state dailyCapMode + Preview Impact) */}
      <SlideOverDrawer
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        title="Bulk Apply Budget Cap"
        subtitle="Preview affected engineers and custom-cap overrides before updating monthly and daily limits across a Team or Business Unit."
        testId="bulk-apply-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setBulkOpen(false)}
              className="ledger-btn-secondary"
              disabled={bulkSaving || bulkPreviewing}
            >
              Cancel
            </button>
            {bulkPreview ? (
              <>
                <button
                  type="button"
                  id="btn-bulk-repreview"
                  onClick={() => void handleBulkPreviewImpact()}
                  className="ledger-btn-secondary"
                  disabled={bulkSaving || bulkPreviewing}
                >
                  {bulkPreviewing ? 'Refreshing…' : 'Refresh Preview'}
                </button>
                <button
                  type="submit"
                  form="bulk-apply-form"
                  id="btn-bulk-confirm-apply"
                  data-testid="btn-bulk-confirm-apply"
                  className="ledger-btn-primary"
                  disabled={bulkSaving || bulkPreviewing}
                >
                  {bulkSaving
                    ? 'Applying…'
                    : `Apply to ${pluralize(bulkPreview.affectedCount ?? bulkPreview.affectedUserCount ?? 0, 'User')}`}
                </button>
              </>
            ) : (
              <button
                type="button"
                id="btn-bulk-preview-impact"
                data-testid="btn-bulk-preview-impact"
                onClick={() => void handleBulkPreviewImpact()}
                className="ledger-btn-primary"
                disabled={bulkPreviewing}
              >
                {bulkPreviewing ? 'Calculating Impact…' : 'Preview Impact'}
              </button>
            )}
          </>
        }
      >
        <form id="bulk-apply-form" onSubmit={handleBulkApplySubmit} className="space-y-4">
          {bulkError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {bulkError}
            </div>
          ) : null}

          <div>
            <label htmlFor="bulk-target-type" className="ledger-label">
              Target Group
            </label>
            <select
              id="bulk-target-type"
              aria-label="Target group"
              value={bulkTargetType}
              onChange={(e) => {
                const next = e.target.value as 'users_in_team' | 'users_in_bu';
                setBulkTargetType(next);
                setBulkPreview(null);
                if (next === 'users_in_team') {
                  setBulkParentId(
                    isTeamManager && userTeamId ? userTeamId : (allTeams[0]?.teamId ?? ''),
                  );
                } else {
                  setBulkParentId(businessUnits[0]?.buId ?? '');
                }
              }}
              className="ledger-input"
            >
              <option value="users_in_team">All active users in a Team</option>
              {!isTeamManager ? (
                <option value="users_in_bu">All active users in a Business Unit</option>
              ) : null}
            </select>
          </div>

          <div>
            <label htmlFor="bulk-parent-id" className="ledger-label">
              {bulkTargetType === 'users_in_team' ? 'Team' : 'Business Unit'}
            </label>
            <select
              id="bulk-parent-id"
              aria-label={
                bulkTargetType === 'users_in_team' ? 'Select target team' : 'Select target business unit'
              }
              value={bulkParentId}
              onChange={(e) => {
                setBulkParentId(e.target.value);
                setBulkPreview(null);
              }}
              required
              className="ledger-input"
            >
              {bulkTargetType === 'users_in_team'
                ? allTeams
                    .filter((t) => !isTeamManager || t.teamId === userTeamId)
                    .map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.name} ({t.buName} · {pluralize(t.userCount, 'member')})
                      </option>
                    ))
                : businessUnits.map((b) => (
                    <option key={b.buId} value={b.buId}>
                      {b.name} ({pluralize(b.teamCount, 'team')} · {pluralize(b.userCount, 'user')})
                    </option>
                  ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="bulk-monthly" className="ledger-label">
                Monthly Ceiling (USD)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-mid">
                <input
                  type="checkbox"
                  aria-label="Uncapped monthly ceiling"
                  checked={bulkMonthlyUncapped}
                  onChange={(e) => {
                    setBulkMonthlyUncapped(e.target.checked);
                    setBulkPreview(null);
                  }}
                  className="rounded border-line accent-plot"
                />
                Uncapped
              </label>
            </div>
            <input
              id="bulk-monthly"
              aria-label="Monthly ceiling in USD"
              type="number"
              min="0"
              step="1"
              required={!bulkMonthlyUncapped}
              disabled={bulkMonthlyUncapped}
              value={bulkMonthlyUncapped ? '' : bulkMonthlyUsd}
              placeholder={bulkMonthlyUncapped ? 'Inherit parent cap' : '250'}
              onChange={(e) => {
                setBulkMonthlyUsd(e.target.value);
                setBulkPreview(null);
              }}
              className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
            />
          </div>

          {/* 3-State Daily Limit Control (BUD-06) */}
          <div className="space-y-2.5 rounded-lg border border-line bg-paper p-3.5">
            <span className="ledger-label">Daily Loop Cap Action</span>
            <div
              role="radiogroup"
              aria-label="Bulk daily cap action"
              data-testid="bulk-daily-cap-mode"
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {(
                [
                  {
                    id: 'keep' as BulkApplyDailyCapMode,
                    label: 'Keep existing',
                    hint: 'Preserve each user’s current daily limit',
                  },
                  {
                    id: 'set' as BulkApplyDailyCapMode,
                    label: 'Set cap',
                    hint: 'Apply uniform daily USD limit',
                  },
                  {
                    id: 'remove' as BulkApplyDailyCapMode,
                    label: 'Remove daily cap',
                    hint: 'Clear daily cap (unlimited/day)',
                  },
                ] as const
              ).map((opt) => {
                const selected = bulkDailyCapMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    id={`bulk-daily-mode-${opt.id}`}
                    data-testid={`bulk-daily-mode-${opt.id}`}
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setBulkDailyCapMode(opt.id);
                      setBulkPreview(null);
                    }}
                    className={cn(
                      'rounded-lg border px-2.5 py-2 text-left transition-colors',
                      selected
                        ? 'border-plot bg-card shadow-xs'
                        : 'border-line bg-card/60 hover:bg-card',
                    )}
                  >
                    <p className="text-xs font-semibold text-ink">{opt.label}</p>
                    <p className="mt-0.5 text-[10.5px] leading-snug text-muted">{opt.hint}</p>
                  </button>
                );
              })}
            </div>

            {bulkDailyCapMode === 'set' ? (
              <div className="pt-1">
                <label htmlFor="bulk-daily" className="ledger-label">
                  Daily Loop Cap (USD)
                </label>
                <input
                  id="bulk-daily"
                  data-testid="bulk-daily-input"
                  aria-label="Daily loop cap in USD"
                  type="number"
                  min="0"
                  step="1"
                  required
                  placeholder="35"
                  value={bulkDailyUsd}
                  onChange={(e) => {
                    setBulkDailyUsd(e.target.value);
                    setBulkPreview(null);
                  }}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            ) : null}
          </div>

          {/* Dry-Run Impact Preview Box */}
          {bulkPreview ? (
            <div
              data-testid="bulk-apply-preview"
              className="space-y-3 rounded-xl border border-accent-border bg-accent-subtle/40 p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">
                  Dry-Run Impact Preview
                </span>
                <span className="rounded-md bg-card px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-plot">
                  {pluralize(
                    bulkPreview.affectedCount ?? bulkPreview.affectedUserCount ?? 0,
                    'active user',
                  )}
                </span>
              </div>

              {(bulkPreview.customCapsOverriddenCount ?? 0) > 0 ? (
                <p className="rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-3 py-2 text-[11.5px] text-status-alert">
                  <strong>{pluralize(bulkPreview.customCapsOverriddenCount ?? 0, 'user')}</strong>{' '}
                  currently have custom caps that will be overwritten by this change.
                </p>
              ) : null}

              {bulkPreview.sampleUsers && bulkPreview.sampleUsers.length > 0 ? (
                <div className="space-y-1">
                  <span className="text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                    Sample Changes (up to 10 users)
                  </span>
                  <ul className="divide-y divide-line rounded-lg border border-line bg-card">
                    {bulkPreview.sampleUsers.slice(0, 6).map((su) => (
                      <li
                        key={su.userId}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono-tabular text-[11px]"
                      >
                        <span className="truncate font-sans font-medium text-ink">
                          {su.displayName}
                        </span>
                        <span className="text-mid">
                          {su.currentMonthlyUncapped
                            ? 'Uncapped'
                            : formatCurrency(su.currentMonthlyUsdLimit, 0)}{' '}
                          →{' '}
                          <strong className="text-ink">
                            {bulkMonthlyUncapped
                              ? 'Uncapped'
                              : formatCurrency(su.nextMonthlyUsdLimit, 0)}
                          </strong>
                          {' · daily '}
                          {su.currentDailyUsdLimit === null
                            ? 'none'
                            : formatCurrency(su.currentDailyUsdLimit, 0)}{' '}
                          →{' '}
                          <strong className="text-ink">
                            {su.nextDailyUsdLimit === null
                              ? 'none'
                              : formatCurrency(su.nextDailyUsdLimit, 0)}
                          </strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-[11.5px] text-mid">
                  No active users match this scope.
                </p>
              )}
            </div>
          ) : null}
        </form>
      </SlideOverDrawer>

      {/* Explicit Offboard Confirmation Modal */}
      {confirmOffboardUser ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="offboard-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/35 p-4 backdrop-blur-[1px]"
        >
          <div className="ledger-surface w-full max-w-md space-y-4 p-6">
            <div>
              <h2 id="offboard-modal-title" className="text-[16px] font-semibold text-ink">
                Offboard {confirmOffboardUser.displayName}?
              </h2>
              <p className="mt-1.5 text-xs leading-relaxed text-mid">
                This will mark{' '}
                <code className="font-mono-tabular text-ink">{confirmOffboardUser.email}</code> as{' '}
                <strong>offboarded</strong> and immediately revoke all active gateway API keys and
                Redis identity bindings. Historical FinOps records remain intact.
              </p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmOffboardUser(null)}
                disabled={busyUserId === confirmOffboardUser.userId}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyUserId === confirmOffboardUser.userId}
                onClick={() => void handleConfirmOffboard(confirmOffboardUser)}
                className="inline-flex items-center justify-center rounded-lg bg-status-blocked px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {busyUserId === confirmOffboardUser.userId
                  ? 'Offboarding…'
                  : 'Confirm Offboard & Revoke Keys'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
