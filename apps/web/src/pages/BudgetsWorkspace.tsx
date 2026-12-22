import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getRoleCapabilities,
  type BudgetStatus,
  type BulkApplyDailyCapMode,
  type HierarchyTreeResponse,
  type IdpProvider,
  type ModelCatalogEntry,
  type OpsCapabilities,
  type PaginatedUsersResponse,
  type ScopeType,
  type UserRole,
  type UserStatus,
} from '@agy/shared';
import {
  AlertTriangle,
  Archive,
  Building2,
  ChevronLeft,
  ChevronRight,
  DollarSign,
  Edit3,
  Layers,
  Loader2,
  MoreHorizontal,
  PauseCircle,
  PieChart,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserMinus,
  UserPlus,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  buildUsersExportCsvUrl,
  bulkApplyCap,
  bulkAssignUsers,
  getHierarchy,
  getModels,
  getOpsSettings,
  getPaginatedUsers,
  importUsersCsv,
  revokeUser,
  updateUser,
  type BulkApplyCapResponse,
  type BulkCsvUserImportResponse,
} from '../api/client';
import { AssignMembersDrawer, type AssignMembersTarget } from '../components/AssignMembersDrawer';
import { BudgetBar } from '../components/BudgetBar';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { DownloadIcon, RefreshCwIcon } from '../components/icons/ShadcnIcons';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import {
  PrelineEmptyState,
  PropertyGridRow,
  QuotaDonutRing,
  SegmentedMicroMeter,
} from '../components/preline/PrelinePrimitives';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { BudgetStatusTag, StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatDisplayCurrency,
  formatIdpProviderLabel,
  formatPercent,
  formatRoleLabel,
  formatShortDate,
  formatSpendPrecise,
  formatUsdSubtitle,
  pluralize,
} from '../utils/format';
import { TopUpsPage } from './TopUpsPage';

export type BudgetsTab = 'structure' | 'people' | 'approvals';

type PeopleSort = 'spend_desc' | 'utilization_desc' | 'requests_desc' | 'name_asc';

/** A link can open the directory with `?sort=`, for example with the highest use of a cap first. */
function readPeopleSort(): PeopleSort {
  const raw = new URLSearchParams(window.location.search).get('sort');
  return raw === 'utilization_desc' || raw === 'requests_desc' || raw === 'name_asc'
    ? raw
    : 'spend_desc';
}

interface BudgetsWorkspaceProps {
  initialTab?: BudgetsTab;
  onTabChange?: (tab: BudgetsTab) => void;
  initialStatusFilter?: 'all' | BudgetStatus;
  initialRoleFilter?: UserRole | '';
  onRoleFilterChange?: (role: UserRole | '') => void;
  userRole?: UserRole | null;
  isOrgAdmin?: boolean;
  currentUserId?: string | null;
  currentBuId?: string | null;
  userTeamId?: string | null;
  capabilities?: OpsCapabilities | null;
  operatorEmail?: string | null;
  pendingTopupsCount: number;
  onPendingCountChange?: (count: number) => void;
  onInspectUsage?: (scopeType: ScopeType, scopeId: string) => void;
  onOrgSummaryChange?: (summary: {
    spendUsd: number;
    limitUsd: number;
    utilizationPct: number;
    orgName: string;
    monthlyUncapped?: boolean;
  }) => void;
  openAddUserNonce?: number;
}

function isLocalProvider(provider: IdpProvider | undefined): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatCompactAuthSource(provider: IdpProvider | undefined): string {
  switch (provider) {
    case 'standalone_local':
    case 'self_serve':
      return 'Local';
    case 'gcp_cloud_identity':
      return 'Cloud Identity';
    case 'entra_id':
      return 'Entra ID';
    case 'generic_oidc':
      return 'OIDC';
    default:
      return provider ?? 'Local';
  }
}

function getInitials(displayName: string, email: string): string {
  const cleaned = displayName.trim();
  if (cleaned) {
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0] ?? ''}${parts[parts.length - 1][0] ?? ''}`.toUpperCase();
    }
    return cleaned.slice(0, 2).toUpperCase();
  }
  const local = email.split('@')[0] ?? 'U';
  return local.slice(0, 2).toUpperCase();
}

function statusToMeterTone(status: BudgetStatus): 'primary' | 'healthy' | 'alert' | 'blocked' {
  if (status === 'blocked') return 'blocked';
  if (status === 'downgraded' || status === 'alert') return 'alert';
  return 'primary';
}

function statusToDonutTone(status: BudgetStatus): 'primary' | 'alert' | 'blocked' {
  if (status === 'blocked') return 'blocked';
  if (status === 'downgraded' || status === 'alert') return 'alert';
  return 'primary';
}

function statusToHealthText(status: BudgetStatus, uncapped?: boolean): string {
  if (uncapped) return 'Uncapped';
  switch (status) {
    case 'healthy':
      return 'Within budget';
    case 'alert':
      return 'Approaching limit';
    case 'downgraded':
      return 'Auto-downgraded';
    case 'blocked':
      return 'Over limit';
  }
}

type DirectoryPerson = PaginatedUsersResponse['items'][number];

/**
 * Says when the limit comes from above the person, for example "Team at 72%". Returns null when the
 * person's own cap is the one that matters, because the status tag already shows that.
 */
function describeParentCap(
  u: DirectoryPerson,
  capUsageByScopeId: Map<string, number>,
): string | null {
  if (!u.effectiveStatus || u.effectiveStatus === 'healthy') return null;

  let scopeLabel: string;
  let usagePct: number | undefined;
  switch (u.limitingScope) {
    case 'team_monthly':
      scopeLabel = 'Team';
      usagePct = capUsageByScopeId.get(u.teamId);
      break;
    case 'bu_monthly':
      scopeLabel = 'Unit';
      usagePct = capUsageByScopeId.get(u.buId);
      break;
    case 'org_monthly':
      scopeLabel = 'Organization';
      usagePct = capUsageByScopeId.get(u.orgId);
      break;
    default:
      return null;
  }

  if (usagePct === undefined) {
    return `${scopeLabel} ${u.effectiveStatus === 'blocked' ? 'at' : 'near'} its cap`;
  }
  // Rounded down, so 99.6% never reads as a cap that has been reached.
  return `${scopeLabel} at ${Math.floor(usagePct)}%`;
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
  initialRoleFilter = '',
  onRoleFilterChange,
  userRole = null,
  isOrgAdmin: isOrgAdminProp,
  currentUserId = null,
  currentBuId = null,
  userTeamId = null,
  capabilities = null,
  operatorEmail = null,
  pendingTopupsCount,
  onPendingCountChange,
  onInspectUsage,
  onOrgSummaryChange,
  openAddUserNonce = 0,
}: BudgetsWorkspaceProps) {
  const { pushToast } = useToast();
  const onOrgSummaryChangeRef = useRef(onOrgSummaryChange);
  onOrgSummaryChangeRef.current = onOrgSummaryChange;
  const effectiveRole: UserRole | null =
    userRole ?? (capabilities?.authMode === 'dev_open' ? 'org_admin' : null);
  const roleCaps = getRoleCapabilities(effectiveRole);
  const isOrgAdmin = isOrgAdminProp ?? effectiveRole === 'org_admin';
  const isBuAdmin = effectiveRole === 'bu_admin';
  const isTeamManager = effectiveRole === 'team_manager';
  const isFinopsViewer = effectiveRole === 'finops_viewer';

  const canManageOrgAndBus = isOrgAdmin && roleCaps.canManageOrgAndBus;
  const canManageTeams = roleCaps.canManageTeams;
  const canManageUsers = roleCaps.canManageUsers;
  const canBulkApplyCaps = roleCaps.canEditMemberCaps;
  const canManageTeamInBu = (buId: string) =>
    isOrgAdmin || (isBuAdmin && (!currentBuId || buId === currentBuId));
  const canInspectTeamUsage = (tm: { buId: string; teamId: string }) =>
    isOrgAdmin ||
    isFinopsViewer ||
    (isBuAdmin && (!currentBuId || tm.buId === currentBuId)) ||
    (isTeamManager && Boolean(userTeamId) && tm.teamId === userTeamId);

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
  const [roleFilter, setRoleFilter] = useState<UserRole | ''>(initialRoleFilter);
  const [accountStatusFilter, setAccountStatusFilter] = useState<'all' | UserStatus>('active');
  const [budgetFilter, setBudgetFilter] = useState<'all' | BudgetStatus>(initialStatusFilter);
  const [sortBy, setSortBy] = useState<PeopleSort>(readPeopleSort);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<
    PaginatedUsersResponse['items'][number] | null
  >(null);
  const peopleAbortRef = useRef<AbortController | null>(null);

  // Structure archived scope visibility & bulk user selection state
  const [showArchivedScopes, setShowArchivedScopes] = useState(false);
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(() => new Set());
  const [bulkMoveTeamId, setBulkMoveTeamId] = useState('');
  const [bulkSetRole, setBulkSetRole] = useState<UserRole | ''>('');
  const [bulkUserBusy, setBulkUserBusy] = useState(false);
  const [bulkConfirmStatus, setBulkConfirmStatus] = useState<'suspended' | 'offboarded' | null>(
    null,
  );
  const [activeOrgAdminCount, setActiveOrgAdminCount] = useState<number | null>(null);

  // Drawers & Modals
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [assignTarget, setAssignTarget] = useState<AssignMembersTarget | null>(null);
  const [openTeamMenuId, setOpenTeamMenuId] = useState<string | null>(null);

  // Bulk Apply Cap Drawer (BUD-06: 3-state dailyCapMode + dryRun Preview Impact)
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkTargetType, setBulkTargetType] = useState<
    'selected_users' | 'users_in_team' | 'users_in_bu'
  >('users_in_team');
  const [bulkSelectedUserIds, setBulkSelectedUserIds] = useState<string[]>([]);
  const [bulkParentId, setBulkParentId] = useState(isTeamManager && userTeamId ? userTeamId : '');
  const [bulkMonthlyUsd, setBulkMonthlyUsd] = useState('250');
  const [bulkMonthlyUncapped, setBulkMonthlyUncapped] = useState(false);
  const [bulkDailyCapMode, setBulkDailyCapMode] = useState<BulkApplyDailyCapMode>('keep');
  const [bulkDailyUsd, setBulkDailyUsd] = useState('35');
  const [bulkPreview, setBulkPreview] = useState<BulkApplyCapResponse | null>(null);
  const [bulkPreviewing, setBulkPreviewing] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);

  // Bulk CSV User Import modal state
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [csvPreview, setCsvPreview] = useState<BulkCsvUserImportResponse | null>(null);
  const [csvPreviewing, setCsvPreviewing] = useState(false);
  const [csvImporting, setCsvImporting] = useState(false);
  const [csvError, setCsvError] = useState<string | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement>(null);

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

  // Keep the directory's sort order in the address, so a link or a reload shows the same list.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (activeTab === 'people' && sortBy !== 'spend_desc') url.searchParams.set('sort', sortBy);
    else url.searchParams.delete('sort');
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, '', url);
    }
  }, [activeTab, sortBy]);

  useEffect(() => {
    setRoleFilter(initialRoleFilter);
    setPage(1);
  }, [initialRoleFilter]);

  useEffect(() => {
    if (!openTeamMenuId) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(`[data-team-menu-root="${openTeamMenuId}"]`)) return;
      setOpenTeamMenuId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenTeamMenuId(null);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openTeamMenuId]);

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
        roleCaps.canViewSettingsReadOnly
          ? getOpsSettings().catch(() => null)
          : Promise.resolve(null),
      ]);
      setTree(h);
      setModels(m);
      const latestOrg = h.organizations?.[0];
      if (latestOrg && onOrgSummaryChangeRef.current) {
        onOrgSummaryChangeRef.current({
          spendUsd: latestOrg.monthlySpendUsd,
          limitUsd: latestOrg.effectiveLimitUsd,
          utilizationPct: latestOrg.utilizationPct,
          orgName: latestOrg.name,
          monthlyUncapped: latestOrg.monthlyUncapped,
        });
      }
      if (ops?.defaultResetTimezone) setOrgTimezone(ops.defaultResetTimezone);
    } catch (err) {
      setTreeError(err instanceof Error ? err.message : 'Failed to load budget structure');
    } finally {
      setLoadingTree(false);
      setRefreshingTree(false);
    }
  }, [roleCaps.canViewSettingsReadOnly]);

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
          role: roleFilter || undefined,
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
    roleFilter,
    accountStatusFilter,
    budgetFilter,
    sortBy,
    page,
    pageSize,
    pushToast,
  ]);

  const loadActiveOrgAdminCount = useCallback(async () => {
    if (!isOrgAdmin) {
      setActiveOrgAdminCount(null);
      return;
    }
    try {
      const res = await getPaginatedUsers({
        role: 'org_admin',
        userStatus: 'active',
        page: 1,
        pageSize: 1,
      });
      setActiveOrgAdminCount(res.total);
    } catch {
      // keep previous count if lookup fails
    }
  }, [isOrgAdmin]);

  useEffect(() => {
    void loadStructure(false);
  }, [loadStructure]);

  useEffect(() => {
    if (activeTab === 'people') {
      void loadPeople();
      void loadActiveOrgAdminCount();
    }
    return () => {
      peopleAbortRef.current?.abort();
    };
  }, [activeTab, loadPeople, loadActiveOrgAdminCount]);

  // Clear People bulk selection cleanly whenever filters or page change
  useEffect(() => {
    setSelectedUserIds(new Set());
    setBulkConfirmStatus(null);
  }, [
    debouncedPeopleQ,
    filterBuId,
    filterTeamId,
    roleFilter,
    accountStatusFilter,
    budgetFilter,
    sortBy,
    page,
    pageSize,
  ]);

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
  const visibleBusinessUnits = useMemo(
    () => (showArchivedScopes ? businessUnits : activeBusinessUnits),
    [showArchivedScopes, businessUnits, activeBusinessUnits],
  );
  const manageableBusinessUnits = useMemo(
    () =>
      isBuAdmin && currentBuId
        ? businessUnits.filter((bu) => bu.buId === currentBuId)
        : businessUnits,
    [businessUnits, isBuAdmin, currentBuId],
  );
  const allTeams = useMemo(
    () => businessUnits.flatMap((bu) => bu.teams.map((t) => ({ ...t, buName: bu.name }))),
    [businessUnits],
  );
  const capUsageByScopeId = useMemo(() => {
    const usage = new Map<string, number>();
    if (primaryOrg) usage.set(primaryOrg.orgId, primaryOrg.utilizationPct);
    for (const bu of businessUnits) usage.set(bu.buId, bu.utilizationPct);
    for (const team of allTeams) usage.set(team.teamId, team.utilizationPct);
    return usage;
  }, [primaryOrg, businessUnits, allTeams]);
  const manageableTeams = useMemo(
    () =>
      isBuAdmin && currentBuId
        ? allTeams.filter((t) => t.buId === currentBuId)
        : allTeams,
    [allTeams, isBuAdmin, currentBuId],
  );
  const activeTeamsInScope = useMemo(
    () => manageableTeams.filter((t) => t.active),
    [manageableTeams],
  );
  const manageableActiveBusWithTeams = useMemo(
    () =>
      manageableBusinessUnits
        .filter((bu) => bu.active)
        .map((bu) => ({
          buId: bu.buId,
          name: bu.name,
          teams: bu.teams.filter((t) => t.active),
        }))
        .filter((bu) => bu.teams.length > 0),
    [manageableBusinessUnits],
  );

  const canSelectPeopleRows = canManageUsers || canBulkApplyCaps;

  const canSelectUserRow = useCallback(
    (u: PaginatedUsersResponse['items'][number]) => {
      const isSelf = Boolean(
        (currentUserId && u.userId === currentUserId) ||
          (operatorEmail &&
            u.email.trim().toLowerCase() === operatorEmail.trim().toLowerCase()),
      );
      const inActorScope =
        isOrgAdmin ||
        (isBuAdmin && (!currentBuId || u.buId === currentBuId)) ||
        (isTeamManager && Boolean(userTeamId) && u.teamId === userTeamId);
      const isProtectedHigherRole = isBuAdmin && u.role === 'org_admin';
      return (
        (roleCaps.canManageUsers || roleCaps.canEditMemberCaps) &&
        inActorScope &&
        !isSelf &&
        !isProtectedHigherRole
      );
    },
    [
      currentUserId,
      operatorEmail,
      isOrgAdmin,
      isBuAdmin,
      currentBuId,
      isTeamManager,
      userTeamId,
      roleCaps.canManageUsers,
      roleCaps.canEditMemberCaps,
    ],
  );

  const eligiblePageUserIds = useMemo(
    () =>
      (peopleRes?.items ?? [])
        .filter((u) => canSelectUserRow(u))
        .map((u) => u.userId),
    [peopleRes, canSelectUserRow],
  );

  const buildAncestorAllowedModels = useCallback(
    (
      scopeType: ScopeType,
      buId?: string,
      teamId?: string,
    ): Array<{ scopeLabel: string; allowedModels: string[] }> => {
      const ancestors: Array<{ scopeLabel: string; allowedModels: string[] }> = [];
      if (!primaryOrg || scopeType === 'org') return ancestors;

      const orgAllowed = primaryOrg.policy.allowedModelIds;
      if (Array.isArray(orgAllowed) && orgAllowed.length > 0) {
        ancestors.push({
          scopeLabel: `Org (${primaryOrg.name})`,
          allowedModels: orgAllowed,
        });
      }
      if (scopeType === 'bu') return ancestors;

      const parentBu = buId ? businessUnits.find((b) => b.buId === buId) : undefined;
      const buAllowed = parentBu?.policy.allowedModelIds;
      if (parentBu && Array.isArray(buAllowed) && buAllowed.length > 0) {
        ancestors.push({
          scopeLabel: `BU (${parentBu.name})`,
          allowedModels: buAllowed,
        });
      }
      if (scopeType === 'team') return ancestors;

      const parentTeam = teamId ? allTeams.find((t) => t.teamId === teamId) : undefined;
      const teamAllowed = parentTeam?.policy.allowedModelIds;
      if (parentTeam && Array.isArray(teamAllowed) && teamAllowed.length > 0) {
        ancestors.push({
          scopeLabel: `Team (${parentTeam.name})`,
          allowedModels: teamAllowed,
        });
      }
      return ancestors;
    },
    [primaryOrg, businessUnits, allTeams],
  );
  const allEligiblePageSelected =
    eligiblePageUserIds.length > 0 &&
    eligiblePageUserIds.every((id) => selectedUserIds.has(id));
  const someEligiblePageSelected =
    eligiblePageUserIds.some((id) => selectedUserIds.has(id)) && !allEligiblePageSelected;
  const drawerOrganizations = useMemo(() => {
    const orgs = tree?.organizations ?? [];
    if (!isBuAdmin || !currentBuId) return orgs;
    return orgs.map((org) => ({
      ...org,
      businessUnits: org.businessUnits.filter((bu) => bu.buId === currentBuId),
    }));
  }, [tree, isBuAdmin, currentBuId]);
  const filteredTeamOptions = useMemo(
    () => (filterBuId ? allTeams.filter((t) => t.buId === filterBuId) : allTeams),
    [allTeams, filterBuId],
  );

  // Open Add Local User drawer automatically when triggered from App Quick Start strip
  const lastAddUserNonceRef = useRef(0);
  useEffect(() => {
    if (
      openAddUserNonce > lastAddUserNonceRef.current &&
      canManageUsers &&
      primaryOrg &&
      manageableTeams.length > 0
    ) {
      lastAddUserNonceRef.current = openAddUserNonce;
      setActiveTab('people');
      setEntityDrawer({
        kind: 'user',
        defaultOrgId: primaryOrg.orgId,
        defaultBuId:
          (isBuAdmin && currentBuId) || filterBuId || manageableBusinessUnits[0]?.buId,
        defaultTeamId: filterTeamId || manageableTeams[0]?.teamId,
      });
    }
  }, [
    openAddUserNonce,
    canManageUsers,
    primaryOrg,
    manageableBusinessUnits,
    manageableTeams,
    isBuAdmin,
    currentBuId,
    filterBuId,
    filterTeamId,
  ]);

  // Derived People KPI summary counts (backed by live facets + hierarchy totals)
  const kpiActiveCount = peopleRes?.facets.active ?? tree?.totals.activeUsers ?? 0;
  const kpiTotalCount = peopleRes?.facets.total ?? tree?.totals.totalUsers ?? 0;
  const kpiSuspendedCount = peopleRes?.facets.suspended ?? tree?.totals.suspendedUsers ?? 0;
  const kpiOffboardedCount = peopleRes?.facets.offboarded ?? tree?.totals.offboardedUsers ?? 0;
  // The directory's status counts follow the chosen account status. This card is about active people,
  // so it does not switch to the suspended or offboarded ones.
  const capCounts = accountStatusFilter === 'active' ? peopleRes?.facets : undefined;
  const kpiAlertCount = capCounts?.alert ?? tree?.totals.alertCount ?? 0;
  const kpiDowngradedCount = capCounts?.downgraded ?? tree?.totals.downgradedCount ?? 0;
  const kpiBlockedCount = capCounts?.blocked ?? tree?.totals.blockedCount ?? 0;
  const kpiNearOrOverCapCount = kpiAlertCount + kpiDowngradedCount + kpiBlockedCount;

  const hasActivePeopleFilters =
    Boolean(debouncedPeopleQ) ||
    Boolean(filterBuId) ||
    (!isTeamManager && Boolean(filterTeamId)) ||
    Boolean(roleFilter) ||
    accountStatusFilter !== 'active' ||
    budgetFilter !== 'all';

  const bulkTargetLabel = useMemo(() => {
    if (bulkTargetType === 'selected_users') {
      return pluralize(bulkSelectedUserIds.length, 'selected engineer');
    }
    if (!bulkParentId) return 'Not selected';
    if (bulkTargetType === 'users_in_team') {
      const tm = allTeams.find((t) => t.teamId === bulkParentId);
      return tm ? `${tm.name} (${tm.buName})` : bulkParentId;
    }
    const bu = businessUnits.find((b) => b.buId === bulkParentId);
    return bu ? bu.name : bulkParentId;
  }, [bulkTargetType, bulkSelectedUserIds.length, bulkParentId, allTeams, businessUnits]);

  const bulkSelectedUserSamples = useMemo(() => {
    if (bulkSelectedUserIds.length === 0) return [];
    const byId = new Map((peopleRes?.items ?? []).map((u) => [u.userId, u]));
    return bulkSelectedUserIds
      .map((id) => byId.get(id))
      .filter((u): u is PaginatedUsersResponse['items'][number] => Boolean(u));
  }, [bulkSelectedUserIds, peopleRes?.items]);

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
      await Promise.all([loadPeople(), loadStructure(true), loadActiveOrgAdminCount()]);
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
      await Promise.all([loadPeople(), loadStructure(true), loadActiveOrgAdminCount()]);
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

  function toggleRowSelection(userId: string) {
    setBulkConfirmStatus(null);
    setSelectedUserIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }

  function toggleAllEligibleOnPage() {
    setBulkConfirmStatus(null);
    setSelectedUserIds((prev) => {
      const next = new Set(prev);
      if (allEligiblePageSelected) {
        for (const id of eligiblePageUserIds) next.delete(id);
      } else {
        for (const id of eligiblePageUserIds) next.add(id);
      }
      return next;
    });
  }

  async function handleBulkUserMutation(
    payload:
      | { targetTeamId: string }
      | { targetRole: UserRole }
      | { targetStatus: 'suspended' | 'offboarded' },
    actionTitle: string,
  ) {
    const userIds = Array.from(selectedUserIds);
    if (userIds.length === 0) return;
    setBulkUserBusy(true);
    try {
      const res = await bulkAssignUsers({ userIds, ...payload });
      if (res.updatedCount === 0 && res.skippedCount > 0) {
        pushToast({
          variant: 'warning',
          title: 'No engineers updated',
          description:
            res.skippedReasons[0]?.reason ??
            `${pluralize(res.skippedCount, 'engineer')} skipped.`,
        });
      } else {
        pushToast({
          variant: res.skippedCount > 0 ? 'warning' : 'success',
          title: `${actionTitle} (${pluralize(res.updatedCount, 'engineer')})`,
          description:
            res.skippedCount > 0
              ? `${pluralize(res.skippedCount, 'engineer')} skipped (${res.skippedReasons[0]?.reason ?? 'restricted'}).`
              : 'Directory updated and Redis caps synced.',
        });
      }
      setSelectedUserIds(new Set());
      setBulkConfirmStatus(null);
      await Promise.all([loadPeople(), loadStructure(true), loadActiveOrgAdminCount()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Bulk action failed',
        description: err instanceof Error ? err.message : 'Unable to update selected engineers',
      });
    } finally {
      setBulkUserBusy(false);
    }
  }

  function openCsvImportModal() {
    setCsvError(null);
    setCsvPreview(null);
    setCsvText('');
    setCsvImportOpen(true);
  }

  function handleInsertSampleCsv() {
    const sampleTeamId = activeTeamsInScope[0]?.teamId ?? manageableTeams[0]?.teamId ?? 'team-core';
    setCsvText(
      [
        'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit',
        `alex.chen@company.example.com,Alex Chen,${sampleTeamId},developer,200,25`,
        `priya.patel@company.example.com,Priya Patel,${sampleTeamId},team_manager,350,40`,
      ].join('\n'),
    );
    setCsvPreview(null);
    setCsvError(null);
  }

  async function handleCsvFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setCsvText(content);
      setCsvPreview(null);
      setCsvError(null);
    } catch {
      setCsvError('Unable to read selected CSV file.');
    } finally {
      if (csvFileInputRef.current) {
        csvFileInputRef.current.value = '';
      }
    }
  }

  async function handleCsvDryRunPreview() {
    if (!csvText.trim()) {
      setCsvError('Paste CSV rows or upload a .csv file first.');
      return;
    }
    setCsvError(null);
    setCsvPreviewing(true);
    try {
      const preview = await importUsersCsv(csvText, true);
      setCsvPreview(preview);
    } catch (err) {
      setCsvPreview(null);
      setCsvError(err instanceof Error ? err.message : 'Unable to validate CSV import.');
    } finally {
      setCsvPreviewing(false);
    }
  }

  async function handleCsvConfirmImport() {
    if (!csvText.trim()) return;
    setCsvError(null);
    setCsvImporting(true);
    try {
      const result = await importUsersCsv(csvText, false);
      pushToast({
        variant: result.errors.length > 0 ? 'warning' : 'success',
        title: `Imported ${result.created + result.updated} users (${result.created} created, ${result.updated} updated)`,
        description:
          result.skipped > 0
            ? `${pluralize(result.skipped, 'row')} skipped due to validation rules.`
            : 'Directory users and budget policies synced to Redis.',
      });
      setCsvImportOpen(false);
      setCsvPreview(null);
      setCsvText('');
      await Promise.all([loadPeople(), loadStructure(true), loadActiveOrgAdminCount()]);
    } catch (err) {
      setCsvError(err instanceof Error ? err.message : 'Bulk CSV user import failed.');
    } finally {
      setCsvImporting(false);
    }
  }

  function openBulkApply() {
    setBulkError(null);
    setBulkPreview(null);
    setBulkDailyCapMode('keep');
    setBulkSelectedUserIds([]);
    if (isTeamManager && userTeamId) {
      setBulkTargetType('users_in_team');
      setBulkParentId(userTeamId);
    } else if (filterTeamId && manageableTeams.some((t) => t.teamId === filterTeamId)) {
      setBulkTargetType('users_in_team');
      setBulkParentId(filterTeamId);
    } else if (filterBuId && manageableBusinessUnits.some((b) => b.buId === filterBuId)) {
      setBulkTargetType('users_in_bu');
      setBulkParentId(filterBuId);
    } else if (manageableTeams[0]) {
      setBulkTargetType('users_in_team');
      setBulkParentId(manageableTeams[0].teamId);
    } else if (manageableBusinessUnits[0]) {
      setBulkTargetType('users_in_bu');
      setBulkParentId(manageableBusinessUnits[0].buId);
    }
    setBulkOpen(true);
  }

  function openBulkApplyForSelectedUsers(userIds: string[]) {
    if (userIds.length === 0) return;
    setBulkError(null);
    setBulkPreview(null);
    setBulkDailyCapMode('keep');
    setBulkSelectedUserIds(userIds);
    setBulkTargetType('selected_users');
    setBulkOpen(true);
  }

  function validateBulkInput(): {
    monthlyNum: number;
    dailyNum: number | null | undefined;
  } | null {
    if (bulkTargetType === 'selected_users') {
      if (bulkSelectedUserIds.length === 0) {
        setBulkError('Select at least one engineer from the directory.');
        return null;
      }
    } else if (!bulkParentId) {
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
      const scopePayload =
        bulkTargetType === 'selected_users'
          ? { userIds: bulkSelectedUserIds }
          : bulkTargetType === 'users_in_team'
            ? { teamId: bulkParentId }
            : { buId: bulkParentId };
      const preview = await bulkApplyCap({
        ...scopePayload,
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
      const scopePayload =
        bulkTargetType === 'selected_users'
          ? { userIds: bulkSelectedUserIds }
          : bulkTargetType === 'users_in_team'
            ? { teamId: bulkParentId }
            : { buId: bulkParentId };
      const res = await bulkApplyCap({
        ...scopePayload,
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
          ? `Set uncapped user policy across ${bulkTargetLabel} and synced Redis.`
          : `Applied $${validated.monthlyNum}/mo (daily: ${bulkDailyCapMode}) across ${bulkTargetLabel} and synced Redis.`,
      });
      setBulkOpen(false);
      setBulkPreview(null);
      if (bulkTargetType === 'selected_users') {
        setSelectedUserIds(new Set());
        setBulkSelectedUserIds([]);
      }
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

  const peopleFrom =
    !peopleRes || peopleRes.total === 0 ? 0 : (peopleRes.page - 1) * peopleRes.pageSize + 1;
  const peopleTo = peopleRes ? Math.min(peopleRes.page * peopleRes.pageSize, peopleRes.total) : 0;

  const currentPageTitle =
    activeTab === 'structure'
      ? 'Org & BU Structure'
      : activeTab === 'people'
        ? 'People Directory'
        : 'Approvals';

  const currentPageSubtitle =
    activeTab === 'structure'
      ? 'Organization ceilings, business unit pacing, and team budget allocations.'
      : activeTab === 'people'
        ? 'Searchable directory of engineers, spend utilization, roles, and individual budget caps.'
        : 'Pending top-up requests, emergency overrides, and approval history.';

  return (
    <div className="space-y-5" data-testid="budgets-workspace">
      {/* Crisp Breadcrumb + Page Title matching Left Sidebar labels */}
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-line pb-4">
        <div className="min-w-0">
          <p className="text-[11.5px] font-medium text-muted">
            Budgets{' '}
            <span aria-hidden="true" className="mx-1 text-line-strong">
              /
            </span>
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2.5">
            <h1 className="text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink">
              {currentPageTitle}
            </h1>
            {activeTab === 'approvals' && pendingTopupsCount > 0 ? (
              <span className="inline-flex min-w-5 items-center justify-center rounded-full border border-status-alert-border bg-status-alert-bg px-2 py-0.5 font-mono-tabular text-[11px] font-semibold leading-none text-status-alert">
                {pendingTopupsCount} pending
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted">{currentPageSubtitle}</p>
        </div>

        {/* Contextual Preline Outline & Primary CTAs (Org & BU Structure only) */}
        {activeTab === 'structure' && primaryOrg ? (
          <div className="flex flex-wrap items-center gap-2">
            {archivedScopeCount > 0 ? (
              <button
                type="button"
                data-testid="btn-toggle-archived-scopes"
                aria-pressed={showArchivedScopes}
                onClick={() => setShowArchivedScopes((v) => !v)}
                className={cn(
                  'inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[12.5px] font-medium transition-colors',
                  showArchivedScopes
                    ? 'border-accent-border bg-accent-subtle text-plot'
                    : 'border-line bg-card text-mid shadow-[var(--shadow-ledger)] hover:bg-well hover:text-ink',
                )}
              >
                <Archive className="size-3.5" strokeWidth={1.75} />
                Show archived ({archivedScopeCount})
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void loadStructure(true)}
              disabled={refreshingTree}
              aria-label="Refresh structure"
              className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid shadow-[var(--shadow-ledger)] transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
            >
              <RefreshCwIcon size={14} spinning={refreshingTree} />
            </button>
            {canBulkApplyCaps ? (
              <button
                type="button"
                id="btn-bulk-apply-cap"
                onClick={openBulkApply}
                className="ledger-btn-secondary h-9 text-[12.5px]"
              >
                <Layers className="size-3.5" strokeWidth={1.75} />
                Bulk Apply Cap
              </button>
            ) : null}
            {canManageOrgAndBus ? (
              <button
                type="button"
                id="btn-new-bu"
                data-testid="btn-new-bu"
                onClick={() =>
                  setEntityDrawer({ kind: 'bu', defaultOrgId: primaryOrg.orgId })
                }
                className="ledger-btn-secondary h-9 text-[12.5px]"
              >
                <Plus className="size-3.5" strokeWidth={2} />
                Business Unit
              </button>
            ) : null}
            {canManageTeams && manageableBusinessUnits.length > 0 ? (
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
                      manageableBusinessUnits.find((b) => b.active)?.buId ||
                      manageableBusinessUnits[0]?.buId,
                  })
                }
                className="ledger-btn-primary h-9 text-[12.5px]"
              >
                <Plus className="size-3.5" strokeWidth={2} />
                New Team
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      {/* TAB 1: Organization -> Business Units -> Teams Structure (O(1) at 50,000+ users) */}
      {activeTab === 'structure' ? (
        loadingTree && !tree ? (
          <LoadingLedger rows={4} />
        ) : treeError && !tree ? (
          <ErrorBanner message={treeError} onRetry={() => void loadStructure(false)} />
        ) : primaryOrg ? (
          <div className="space-y-5" data-testid="hierarchy-page">
            {/* Preline Analytics Survey Budget Burn Hero Card */}
            {(() => {
              const allocatedBuUsd = activeBusinessUnits.reduce(
                (acc, b) => acc + (b.policy.monthlyUncapped ? 0 : b.effectiveLimitUsd),
                0,
              );
              const hasUncappedBu = activeBusinessUnits.some((b) => b.policy.monthlyUncapped);
              const overAllocated =
                !primaryOrg.policy.monthlyUncapped &&
                primaryOrg.effectiveLimitUsd > 0 &&
                allocatedBuUsd > primaryOrg.effectiveLimitUsd;
              const buAllocationPct =
                !primaryOrg.policy.monthlyUncapped && primaryOrg.effectiveLimitUsd > 0
                  ? Math.min(100, (allocatedBuUsd / primaryOrg.effectiveLimitUsd) * 100)
                  : allocatedBuUsd > 0
                    ? 100
                    : 0;
              const activeUsers = tree?.totals.activeUsers ?? primaryOrg.userCount;
              const totalUsers = tree?.totals.totalUsers ?? primaryOrg.userCount;
              const activeCoveragePct =
                totalUsers > 0 ? (activeUsers / totalUsers) * 100 : 0;

              return (
                <section className="preline-card p-5 sm:p-6">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="flex min-w-0 items-start gap-3">
                      <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-accent-border bg-accent-subtle text-plot">
                        <Building2 className="size-4" strokeWidth={1.75} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="truncate text-[16px] font-semibold text-ink">
                            {primaryOrg.name}
                          </h2>
                          <BudgetStatusTag status={primaryOrg.status} />
                          {primaryOrg.costCenter ? (
                            <span className="rounded-md border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                              {primaryOrg.costCenter}
                            </span>
                          ) : null}
                          {overAllocated ? (
                            <span className="inline-flex items-center rounded-full border border-status-alert-border bg-status-alert-bg px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-status-alert">
                              Over-allocated by{' '}
                              {formatCurrency(allocatedBuUsd - primaryOrg.effectiveLimitUsd, 0)}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-[12.5px] text-muted">
                          {pluralize(primaryOrg.buCount, 'business unit')} ·{' '}
                          {pluralize(primaryOrg.teamCount, 'team')} ·{' '}
                          {tree && tree.totals.activeUsers !== primaryOrg.userCount
                            ? `${tree.totals.activeUsers.toLocaleString('en-US')} active · ${primaryOrg.userCount.toLocaleString('en-US')} total`
                            : pluralize(
                                primaryOrg.userCount,
                                'provisioned person',
                                'provisioned people',
                              )}
                        </p>
                      </div>
                    </div>

                    {canManageOrgAndBus ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          id="btn-edit-org"
                          data-testid="btn-edit-org"
                          onClick={() => setEntityDrawer({ kind: 'edit-org', org: primaryOrg })}
                          className="ledger-btn-secondary h-9 text-[12.5px]"
                        >
                          <Edit3 className="size-3.5" strokeWidth={1.75} />
                          Edit
                        </button>
                        <button
                          type="button"
                          id="btn-edit-org-cap"
                          data-testid="btn-edit-org-cap"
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
                      </div>
                    ) : null}
                  </div>

                  {/* Survey Burn Hero Headline + Full-Width 8px Progress Bar */}
                  <div className="mt-5 rounded-xl border border-line bg-paper/60 p-4 sm:p-5">
                    <div className="flex flex-wrap items-baseline justify-between gap-3">
                      <div className="flex flex-wrap items-baseline gap-2 font-mono-tabular">
                        <span
                          title={formatUsdSubtitle(primaryOrg.monthlySpendUsd, 2) ?? undefined}
                          className="text-[28px] leading-8 font-semibold tracking-tight text-ink"
                        >
                          {formatSpendPrecise(primaryOrg.monthlySpendUsd)}
                        </span>
                        <span className="text-[15px] font-medium text-muted">
                          {primaryOrg.policy.monthlyUncapped
                            ? '/ Uncapped ceiling'
                            : `/ ${formatDisplayCurrency(primaryOrg.effectiveLimitUsd, { decimals: 0 })}`}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-xs">
                        {primaryOrg.activeTopupUsd > 0 ? (
                          <span className="rounded-full border border-status-healthy-border bg-positive-soft px-2 py-0.5 text-[11px] font-medium text-positive">
                            +{formatCurrency(primaryOrg.activeTopupUsd, 0)} top-up
                          </span>
                        ) : null}
                        <span className="rounded-full border border-line bg-card px-2.5 py-0.5 font-semibold text-ink">
                          {primaryOrg.policy.monthlyUncapped
                            ? 'Uncapped'
                            : `${formatPercent(primaryOrg.utilizationPct)} used`}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3.5">
                      {primaryOrg.policy.monthlyUncapped ? (
                        <div
                          aria-label="Uncapped monthly budget"
                          className="h-2 w-full rounded-full bg-well"
                        />
                      ) : (
                        <BudgetBar
                          utilizationPct={primaryOrg.utilizationPct}
                          status={primaryOrg.status}
                          alertPct1={primaryOrg.policy.alertPct1}
                          alertPct2={primaryOrg.policy.alertPct2}
                          downgradePct={primaryOrg.policy.downgradePct}
                          hardStopPct={primaryOrg.policy.hardStopPct}
                          compact
                          showTicks
                          showTickLabels
                        />
                      )}
                    </div>

                    {/* 3-Column 10-Block SegmentedMicroMeter Strip */}
                    <div className="mt-5 grid grid-cols-1 gap-4 border-t border-line pt-4 sm:grid-cols-3">
                      <div>
                        <SegmentedMicroMeter
                          valuePct={buAllocationPct}
                          segments={10}
                          tone={overAllocated ? 'alert' : 'primary'}
                          label="BU Allocation"
                          valueText={
                            primaryOrg.policy.monthlyUncapped
                              ? formatCurrency(allocatedBuUsd, 0)
                              : `${formatCurrency(allocatedBuUsd, 0)} / ${formatCurrency(primaryOrg.effectiveLimitUsd, 0)}`
                          }
                        />
                        <p className="mt-1.5 text-[11px] text-muted">
                          {overAllocated
                            ? `Exceeds org ceiling by ${formatCurrency(allocatedBuUsd - primaryOrg.effectiveLimitUsd, 0)}`
                            : hasUncappedBu
                              ? 'Includes uncapped business unit'
                              : `${Math.round(buAllocationPct)}% of org ceiling assigned`}
                        </p>
                      </div>

                      <div>
                        <SegmentedMicroMeter
                          valuePct={
                            primaryOrg.policy.monthlyUncapped ? 0 : primaryOrg.utilizationPct
                          }
                          segments={10}
                          tone={statusToMeterTone(primaryOrg.status)}
                          label="MTD Utilization"
                          valueText={
                            primaryOrg.policy.monthlyUncapped
                              ? 'Uncapped'
                              : formatPercent(primaryOrg.utilizationPct)
                          }
                        />
                        <p className="mt-1.5 font-mono-tabular text-[11px] text-muted">
                          Tiers {primaryOrg.policy.alertPct1}% · {primaryOrg.policy.alertPct2}% ·{' '}
                          {primaryOrg.policy.downgradePct}% · {primaryOrg.policy.hardStopPct}%
                        </p>
                      </div>

                      <div>
                        <SegmentedMicroMeter
                          valuePct={activeCoveragePct}
                          segments={10}
                          tone="healthy"
                          label="Active Coverage"
                          valueText={`${activeUsers.toLocaleString('en-US')} / ${totalUsers.toLocaleString('en-US')}`}
                        />
                        <p className="mt-1.5 text-[11px] text-muted">
                          {Math.round(activeCoveragePct)}% of provisioned users active
                        </p>
                      </div>
                    </div>
                  </div>
                </section>
              );
            })()}

            {/* Business Units & Teams — Preline CRM Projects Health Scorecards */}
            <div className="space-y-4">
              {visibleBusinessUnits.map((bu) => {
                const activeBuTeams = bu.teams.filter((t) => t.active);
                const visibleTeams = showArchivedScopes ? bu.teams : activeBuTeams;
                const teamCapSum = activeBuTeams.reduce(
                  (acc, t) => acc + (t.policy.monthlyUncapped ? 0 : t.effectiveLimitUsd),
                  0,
                );
                const overBu =
                  !bu.policy.monthlyUncapped &&
                  bu.effectiveLimitUsd > 0 &&
                  teamCapSum > bu.effectiveLimitUsd;
                const cannotDeleteBu = bu.active && activeBusinessUnits.length <= 1;

                return (
                  <section
                    key={bu.buId}
                    className={cn(
                      'rounded-xl border border-line bg-card shadow-[var(--shadow-ledger)]',
                      !bu.active && 'border-dashed opacity-85',
                    )}
                  >
                    {/* BU Header Scorecard */}
                    <div className="flex flex-wrap items-start justify-between gap-4 rounded-t-xl px-5 py-4">
                      <div className="flex min-w-0 items-center gap-3">
                        <QuotaDonutRing
                          pct={bu.policy.monthlyUncapped ? 0 : bu.utilizationPct}
                          size={38}
                          strokeWidth={4}
                          tone={statusToDonutTone(bu.status)}
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="truncate text-[15px] font-semibold text-ink">
                              {bu.name}
                            </h3>
                            <BudgetStatusTag status={bu.status} />
                            {!bu.active ? <StatusTag label="Archived" tone="neutral" /> : null}
                            {bu.costCenter ? (
                              <span className="rounded-md border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                                {bu.costCenter}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[12px] text-muted">
                            {pluralize(bu.teamCount, 'team')} ·{' '}
                            {pluralize(bu.userCount, 'person', 'people')}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {onInspectUsage && !isTeamManager ? (
                          <button
                            type="button"
                            onClick={() => onInspectUsage('bu', bu.buId)}
                            className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                          >
                            <PieChart className="size-3.5 text-plot" strokeWidth={1.75} />
                            Usage
                          </button>
                        ) : null}
                        {canManageOrgAndBus ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setEntityDrawer({ kind: 'edit-bu', bu })}
                              className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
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
                                  ancestorAllowedModels: buildAncestorAllowedModels('bu'),
                                })
                              }
                              className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                            >
                              <Edit3 className="size-3.5" strokeWidth={1.75} />
                              Cap
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-delete-bu-${bu.buId}`}
                              aria-label={`Delete ${bu.name}`}
                              title={
                                cannotDeleteBu
                                  ? 'Cannot delete the last active business unit'
                                  : `Delete ${bu.name}`
                              }
                              disabled={cannotDeleteBu}
                              onClick={() =>
                                setDeleteTarget({
                                  kind: 'bu',
                                  bu,
                                  alternateBus: activeBusinessUnits.filter(
                                    (alt) => alt.buId !== bu.buId,
                                  ),
                                })
                              }
                              className="grid size-8 place-items-center rounded-lg border border-line bg-card text-muted shadow-[var(--shadow-ledger)] transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <Trash2 className="size-3.5" strokeWidth={1.75} />
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>

                    {/* BU CRM Health Strip */}
                    <div className="grid grid-cols-1 gap-4 border-t border-line/80 bg-paper/50 px-5 py-3.5 sm:grid-cols-3">
                      <div className="min-w-0">
                        <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
                          MTD Spend vs Cap
                        </p>
                        <div className="mt-1 flex items-baseline gap-1.5 font-mono-tabular">
                          <span
                            title={formatUsdSubtitle(bu.monthlySpendUsd, 2) ?? undefined}
                            className="text-[15px] font-semibold text-ink"
                          >
                            {formatSpendPrecise(bu.monthlySpendUsd)}
                          </span>
                          <span className="text-xs text-muted">
                            {bu.policy.monthlyUncapped
                              ? '/ Uncapped'
                              : `/ ${formatDisplayCurrency(bu.effectiveLimitUsd, { decimals: 0 })}`}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted">
                          {statusToHealthText(bu.status, bu.policy.monthlyUncapped)}
                        </p>
                      </div>

                      <div className="min-w-0">
                        <SegmentedMicroMeter
                          valuePct={bu.policy.monthlyUncapped ? 0 : bu.utilizationPct}
                          segments={5}
                          tone={statusToMeterTone(bu.status)}
                          label="Threshold Pacing"
                          valueText={
                            bu.policy.monthlyUncapped
                              ? 'Uncapped'
                              : formatPercent(bu.utilizationPct)
                          }
                        />
                        <p className="mt-1 font-mono-tabular text-[11px] text-muted">
                          {bu.policy.alertPct1}/{bu.policy.alertPct2}/{bu.policy.downgradePct}/
                          {bu.policy.hardStopPct}% tiers
                        </p>
                      </div>

                      <div className="min-w-0">
                        <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
                          Team Cap Allocation
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono-tabular">
                          <span className="text-[14px] font-semibold text-ink">
                            {formatCurrency(teamCapSum, 0)}
                          </span>
                          {overBu ? (
                            <span className="rounded-full border border-status-alert-border bg-status-alert-bg px-2 py-0.5 text-[10.5px] font-semibold text-status-alert">
                              +{formatCurrency(teamCapSum - bu.effectiveLimitUsd, 0)} over BU
                            </span>
                          ) : (
                            <span className="text-[11px] text-muted">
                              across {pluralize(activeBuTeams.length, 'active team')}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Teams inside BU — Preline CRM Projects Health Scorecards */}
                    <div className="rounded-b-xl border-t border-line bg-paper/30 p-4 sm:p-5">
                      {visibleTeams.length === 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px] text-muted">
                          <span>
                            {bu.teams.length > 0
                              ? 'All teams in this business unit are archived.'
                              : 'No teams in this business unit.'}
                          </span>
                          {bu.teams.length > 0 && !showArchivedScopes ? (
                            <button
                              type="button"
                              onClick={() => setShowArchivedScopes(true)}
                              className="text-xs font-medium text-plot hover:underline"
                            >
                              Show archived ({bu.teams.length})
                            </button>
                          ) : null}
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {visibleTeams.map((tm) => {
                            const isExpiredCohort = Boolean(
                              tm.expiresAt && Date.parse(tm.expiresAt) <= Date.now(),
                            );
                            const cannotDeleteTeam = tm.active && activeTeamsInScope.length <= 1;
                            return (
                              <article
                                key={tm.teamId}
                                className={cn(
                                  'rounded-xl border border-line bg-card p-4 transition-colors hover:border-line-strong',
                                  !tm.active && 'border-dashed opacity-85',
                                )}
                              >
                                <div className="flex flex-wrap items-start justify-between gap-3">
                                  <div className="flex min-w-0 items-center gap-3">
                                    <QuotaDonutRing
                                      pct={tm.policy.monthlyUncapped ? 0 : tm.utilizationPct}
                                      size={34}
                                      strokeWidth={3.5}
                                      tone={statusToDonutTone(tm.status)}
                                    />
                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="truncate text-[14px] font-semibold text-ink">
                                          {tm.name}
                                        </span>
                                        <BudgetStatusTag status={tm.status} />
                                        {!tm.active ? (
                                          <StatusTag label="Archived" tone="neutral" />
                                        ) : null}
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
                                      <p className="mt-0.5 truncate text-[12px] text-muted">
                                        {pluralize(tm.userCount, 'person', 'people')} · Lead{' '}
                                        {tm.managerEmail}
                                      </p>
                                    </div>
                                  </div>

                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {canManageTeamInBu(tm.buId) ? (
                                      <>
                                        <button
                                          type="button"
                                          data-testid={`btn-assign-team-${tm.teamId}`}
                                          disabled={!tm.active}
                                          title={
                                            tm.active
                                              ? `Assign engineers to ${tm.name}`
                                              : 'Reactivate team before assigning engineers'
                                          }
                                          onClick={() =>
                                            setAssignTarget({ team: tm, buName: bu.name })
                                          }
                                          className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                        >
                                          <UserPlus
                                            className="size-3.5 text-plot"
                                            strokeWidth={1.75}
                                          />
                                          Assign
                                        </button>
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
                                              ancestorAllowedModels: buildAncestorAllowedModels(
                                                'team',
                                                bu.buId,
                                              ),
                                            })
                                          }
                                          className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                        >
                                          Cap
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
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
                                            })
                                          }
                                          className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                        >
                                          <Zap
                                            className="size-3 text-plot"
                                            strokeWidth={1.75}
                                          />
                                          Top-up
                                        </button>

                                        {/* Accessible Overflow Menu for secondary team actions */}
                                        <div
                                          data-team-menu-root={tm.teamId}
                                          className="relative"
                                        >
                                          <button
                                            type="button"
                                            data-testid={`btn-team-menu-${tm.teamId}`}
                                            aria-haspopup="menu"
                                            aria-expanded={openTeamMenuId === tm.teamId}
                                            aria-label={`More actions for ${tm.name}`}
                                            onClick={() =>
                                              setOpenTeamMenuId((prev) =>
                                                prev === tm.teamId ? null : tm.teamId,
                                              )
                                            }
                                            className={cn(
                                              'grid size-8 place-items-center rounded-lg border bg-card text-mid shadow-[var(--shadow-ledger)] transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                                              openTeamMenuId === tm.teamId
                                                ? 'border-plot text-ink'
                                                : 'border-line',
                                            )}
                                          >
                                            <MoreHorizontal
                                              className="size-4"
                                              strokeWidth={1.75}
                                              aria-hidden="true"
                                            />
                                          </button>

                                          {openTeamMenuId === tm.teamId ? (
                                            <div
                                              role="menu"
                                              aria-label={`${tm.name} actions`}
                                              data-testid={`team-menu-dropdown-${tm.teamId}`}
                                              className="absolute right-0 top-full z-30 mt-1.5 w-48 rounded-xl border border-line bg-card p-1 shadow-[var(--shadow-popover)]"
                                            >
                                              <button
                                                type="button"
                                                role="menuitem"
                                                onClick={() => {
                                                  setOpenTeamMenuId(null);
                                                  setFilterBuId(bu.buId);
                                                  setFilterTeamId(tm.teamId);
                                                  setPage(1);
                                                  selectBudgetsTab('people');
                                                }}
                                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-well"
                                              >
                                                <Users
                                                  className="size-3.5 text-muted"
                                                  strokeWidth={1.75}
                                                  aria-hidden="true"
                                                />
                                                <span>
                                                  View People (
                                                  {tm.userCount.toLocaleString('en-US')})
                                                </span>
                                              </button>

                                              {onInspectUsage && canInspectTeamUsage(tm) ? (
                                                <button
                                                  type="button"
                                                  role="menuitem"
                                                  onClick={() => {
                                                    setOpenTeamMenuId(null);
                                                    onInspectUsage('team', tm.teamId);
                                                  }}
                                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-well"
                                                >
                                                  <PieChart
                                                    className="size-3.5 text-plot"
                                                    strokeWidth={1.75}
                                                    aria-hidden="true"
                                                  />
                                                  <span>View Usage</span>
                                                </button>
                                              ) : null}

                                              <button
                                                type="button"
                                                role="menuitem"
                                                onClick={() => {
                                                  setOpenTeamMenuId(null);
                                                  setEntityDrawer({
                                                    kind: 'edit-team',
                                                    team: tm,
                                                  });
                                                }}
                                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-ink transition-colors hover:bg-well"
                                              >
                                                <Edit3
                                                  className="size-3.5 text-muted"
                                                  strokeWidth={1.75}
                                                  aria-hidden="true"
                                                />
                                                <span>Edit Team</span>
                                              </button>

                                              <div
                                                role="separator"
                                                className="my-1 border-t border-line"
                                              />

                                              <button
                                                type="button"
                                                role="menuitem"
                                                data-testid={`btn-delete-team-${tm.teamId}`}
                                                title={
                                                  cannotDeleteTeam
                                                    ? 'Cannot delete the last active team'
                                                    : `Delete ${tm.name}`
                                                }
                                                disabled={cannotDeleteTeam}
                                                onClick={() => {
                                                  setOpenTeamMenuId(null);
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
                                                  });
                                                }}
                                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-status-blocked transition-colors hover:bg-status-blocked-bg disabled:cursor-not-allowed disabled:opacity-40"
                                              >
                                                <Trash2
                                                  className="size-3.5"
                                                  strokeWidth={1.75}
                                                  aria-hidden="true"
                                                />
                                                <span>Delete Team</span>
                                              </button>
                                            </div>
                                          ) : null}
                                        </div>
                                      </>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setFilterBuId(bu.buId);
                                            setFilterTeamId(tm.teamId);
                                            setPage(1);
                                            selectBudgetsTab('people');
                                          }}
                                          className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                        >
                                          View People ({tm.userCount.toLocaleString('en-US')})
                                        </button>
                                        {onInspectUsage && canInspectTeamUsage(tm) ? (
                                          <button
                                            type="button"
                                            onClick={() => onInspectUsage('team', tm.teamId)}
                                            className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                          >
                                            <PieChart
                                              className="size-3.5 text-plot"
                                              strokeWidth={1.75}
                                            />
                                            View Usage
                                          </button>
                                        ) : null}
                                        {isTeamManager && userTeamId === tm.teamId ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setTopUpTarget({
                                                mode: 'request',
                                                scopeType: 'team',
                                                scopeId: tm.teamId,
                                                scopeName: tm.name,
                                                requesterUserId: currentUserId ?? undefined,
                                                monthlySpendUsd: tm.monthlySpendUsd,
                                                effectiveLimitUsd: tm.effectiveLimitUsd,
                                                monthlyUncapped: tm.policy.monthlyUncapped,
                                                activeTopupUsd: tm.activeTopupUsd,
                                                status: tm.status,
                                              })
                                            }
                                            className="ledger-btn-secondary h-8 whitespace-nowrap px-2.5 text-[12px]"
                                          >
                                            <Zap
                                              className="size-3 text-plot"
                                              strokeWidth={1.75}
                                            />
                                            Top-up
                                          </button>
                                        ) : null}
                                      </>
                                    )}
                                  </div>
                                </div>

                                {/* Team CRM 3-Column Health Scorecard Metrics */}
                                <div className="mt-3.5 grid grid-cols-1 gap-3.5 border-t border-line/70 pt-3 sm:grid-cols-3">
                                  <div className="min-w-0">
                                    <span className="text-[11px] font-medium text-muted">
                                      Pacing Status
                                    </span>
                                    <p className="mt-0.5 text-[13px] font-semibold text-ink">
                                      {statusToHealthText(tm.status, tm.policy.monthlyUncapped)}
                                    </p>
                                    <p className="font-mono-tabular text-[11px] text-muted">
                                      {pluralize(tm.requestCount, 'request')} MTD
                                    </p>
                                  </div>

                                  <div className="min-w-0">
                                    <SegmentedMicroMeter
                                      valuePct={tm.policy.monthlyUncapped ? 0 : tm.utilizationPct}
                                      segments={5}
                                      tone={statusToMeterTone(tm.status)}
                                      label="Thresholds (70/85/90/100%)"
                                      valueText={
                                        tm.policy.monthlyUncapped
                                          ? 'Uncapped'
                                          : formatPercent(tm.utilizationPct)
                                      }
                                    />
                                  </div>

                                  <div className="min-w-0 sm:text-right">
                                    <span className="text-[11px] font-medium text-muted">
                                      MTD Spend
                                    </span>
                                    <div className="mt-0.5 flex items-baseline gap-1 font-mono-tabular sm:justify-end">
                                      <span
                                        title={
                                          formatUsdSubtitle(tm.monthlySpendUsd, 2) ?? undefined
                                        }
                                        className="text-[14px] font-semibold text-ink"
                                      >
                                        {formatSpendPrecise(tm.monthlySpendUsd)}
                                      </span>
                                      <span className="text-xs text-muted">
                                        {tm.policy.monthlyUncapped
                                          ? '/ Uncapped'
                                          : `/ ${formatDisplayCurrency(tm.effectiveLimitUsd, { decimals: 0 })}`}
                                      </span>
                                    </div>
                                    {tm.activeTopupUsd > 0 ? (
                                      <p className="font-mono-tabular text-[11px] text-positive">
                                        +{formatCurrency(tm.activeTopupUsd, 0)} active top-up
                                      </p>
                                    ) : null}
                                  </div>
                                </div>
                              </article>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        ) : null
      ) : activeTab === 'people' ? (
        /* TAB 2: Server-Paginated 1,000–50,000+ People Directory (Preline Admin Users Pattern) */
        <div className="space-y-4" data-testid="people-directory">
          {/* 4-Up Preline Admin KPI Summary Strip */}
          <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
            <button
              type="button"
              aria-pressed={accountStatusFilter === 'active' && budgetFilter === 'all'}
              onClick={() => {
                setAccountStatusFilter('active');
                setBudgetFilter('all');
                setPage(1);
              }}
              className={cn(
                'preline-card flex flex-col justify-between p-4 text-left transition-colors hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                accountStatusFilter === 'active' &&
                  budgetFilter === 'all' &&
                  'border-plot ring-1 ring-plot/30',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="grid size-8 place-items-center rounded-lg border border-accent-border bg-accent-subtle text-plot">
                  <Users className="size-4" strokeWidth={1.75} />
                </span>
                <span className="rounded-full bg-well px-2 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid">
                  {kpiTotalCount > 0
                    ? `${Math.round((kpiActiveCount / kpiTotalCount) * 100)}%`
                    : '0%'}
                </span>
              </div>
              <div className="mt-3">
                <p className="text-xs font-medium text-muted">Active Engineers</p>
                <p className="mt-0.5 font-mono-tabular text-[22px] leading-7 font-semibold tracking-tight text-ink">
                  {kpiActiveCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 truncate text-[11px] text-muted">
                  of {kpiTotalCount.toLocaleString('en-US')} provisioned
                </p>
              </div>
            </button>

            <button
              type="button"
              aria-pressed={
                budgetFilter === 'alert' ||
                budgetFilter === 'downgraded' ||
                budgetFilter === 'blocked'
              }
              onClick={() => {
                setAccountStatusFilter('active');
                setBudgetFilter(
                  kpiBlockedCount > 0
                    ? 'blocked'
                    : kpiDowngradedCount > 0
                      ? 'downgraded'
                      : 'alert',
                );
                setPage(1);
              }}
              className={cn(
                'preline-card flex flex-col justify-between p-4 text-left transition-colors hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                (budgetFilter === 'alert' ||
                  budgetFilter === 'downgraded' ||
                  budgetFilter === 'blocked') &&
                  'border-plot ring-1 ring-plot/30',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="grid size-8 place-items-center rounded-lg border border-status-alert-border bg-status-alert-bg text-status-alert">
                  <AlertTriangle className="size-4" strokeWidth={1.75} />
                </span>
                {kpiBlockedCount > 0 ? (
                  <span className="rounded-full border border-status-blocked-border bg-status-blocked-bg px-2 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-status-blocked">
                    {kpiBlockedCount} blocked
                  </span>
                ) : null}
              </div>
              <div className="mt-3">
                <p className="text-xs font-medium text-muted">Near / Over Cap</p>
                <p className="mt-0.5 font-mono-tabular text-[22px] leading-7 font-semibold tracking-tight text-ink">
                  {kpiNearOrOverCapCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
                  {kpiAlertCount} near cap · {kpiDowngradedCount} downgraded
                </p>
              </div>
            </button>

            <button
              type="button"
              aria-pressed={accountStatusFilter === 'suspended'}
              onClick={() => {
                setAccountStatusFilter('suspended');
                setBudgetFilter('all');
                setPage(1);
              }}
              className={cn(
                'preline-card flex flex-col justify-between p-4 text-left transition-colors hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                accountStatusFilter === 'suspended' && 'border-plot ring-1 ring-plot/30',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="grid size-8 place-items-center rounded-lg border border-status-downgraded-border bg-status-downgraded-bg text-status-downgraded">
                  <PauseCircle className="size-4" strokeWidth={1.75} />
                </span>
              </div>
              <div className="mt-3">
                <p className="text-xs font-medium text-muted">Suspended</p>
                <p className="mt-0.5 font-mono-tabular text-[22px] leading-7 font-semibold tracking-tight text-ink">
                  {kpiSuspendedCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 truncate text-[11px] text-muted">
                  Temporarily paused access
                </p>
              </div>
            </button>

            <button
              type="button"
              aria-pressed={accountStatusFilter === 'offboarded'}
              onClick={() => {
                setAccountStatusFilter('offboarded');
                setBudgetFilter('all');
                setPage(1);
              }}
              className={cn(
                'preline-card flex flex-col justify-between p-4 text-left transition-colors hover:border-line-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                accountStatusFilter === 'offboarded' && 'border-plot ring-1 ring-plot/30',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="grid size-8 place-items-center rounded-lg border border-status-blocked-border bg-status-blocked-bg text-status-blocked">
                  <UserMinus className="size-4" strokeWidth={1.75} />
                </span>
              </div>
              <div className="mt-3">
                <p className="text-xs font-medium text-muted">Offboarded</p>
                <p className="mt-0.5 font-mono-tabular text-[22px] leading-7 font-semibold tracking-tight text-ink">
                  {kpiOffboardedCount.toLocaleString('en-US')}
                </p>
                <p className="mt-0.5 truncate text-[11px] text-muted">
                  Revoked &amp; archived seats
                </p>
              </div>
            </button>
          </div>

          {/* People Directory Card (Preline Admin Users DataTable) */}
          <section className="preline-card overflow-hidden">
            {/* Row 1: Preline Underline Account Status Tabs + Guardrail Filter Pills */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5">
              <div
                role="tablist"
                aria-label="Filter by account status"
                data-testid="people-account-status-filter"
                className="flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap no-scrollbar"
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
                    role="tab"
                    data-testid={`people-account-status-${id}`}
                    aria-selected={accountStatusFilter === id}
                    onClick={() => {
                      setAccountStatusFilter(id);
                      setPage(1);
                    }}
                    className={cn(
                      'relative -mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-3 text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                      accountStatusFilter === id
                        ? 'border-plot text-plot'
                        : 'border-transparent text-muted hover:border-line-strong hover:text-ink',
                    )}
                  >
                    <span>{label}</span>
                    {count !== undefined ? (
                      <span className="rounded-full bg-well px-1.5 py-0.5 font-mono-tabular text-[11px] text-mid">
                        {count.toLocaleString('en-US')}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>

              {/* Budget Guardrail Status Filter */}
              <div
                role="group"
                aria-label="Filter by budget status"
                className="flex max-w-full items-center gap-1 overflow-x-auto whitespace-nowrap py-2 no-scrollbar"
              >
                {(
                  [
                    ['all', 'All caps', undefined],
                    ['healthy', 'Healthy', peopleRes?.facets.healthy],
                    ['alert', 'Near cap', peopleRes?.facets.alert],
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
                      'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[12px] font-medium transition-colors',
                      budgetFilter === id
                        ? 'border-accent-border bg-accent-subtle text-plot'
                        : 'border-transparent text-muted hover:bg-well hover:text-ink',
                    )}
                  >
                    <span>{label}</span>
                    {count !== undefined ? (
                      <span className="font-mono-tabular text-[11px] opacity-80">
                        {count.toLocaleString('en-US')}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </div>

            {/* Row 2: Soft Search Input, Bordered Dropdown Filters, CSV Export & + Add Person */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-5 py-3.5">
              <div className="relative min-w-[220px] flex-1 sm:max-w-sm">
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
                  placeholder="Search name, email, team…"
                  className="preline-search-soft pl-9"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!isTeamManager ? (
                  <select
                    aria-label="Filter business unit"
                    value={filterBuId}
                    onChange={(e) => {
                      setFilterBuId(e.target.value);
                      setFilterTeamId('');
                      setPage(1);
                    }}
                    className="h-9 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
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
                    className="h-9 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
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
                  id="people-role-filter"
                  data-testid="people-role-filter"
                  aria-label="Filter role"
                  value={roleFilter}
                  onChange={(e) => {
                    const next = e.target.value as UserRole | '';
                    setRoleFilter(next);
                    onRoleFilterChange?.(next);
                    setPage(1);
                  }}
                  className="h-9 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
                >
                  <option value="">All roles</option>
                  <option value="org_admin">Org Admin</option>
                  <option value="bu_admin">BU Admin</option>
                  <option value="team_manager">Team Manager</option>
                  <option value="finops_viewer">FinOps Viewer</option>
                  <option value="developer">Developer</option>
                </select>

                <select
                  aria-label="Sort people"
                  value={sortBy}
                  onChange={(e) => {
                    setSortBy(e.target.value as typeof sortBy);
                    setPage(1);
                  }}
                  className="h-9 rounded-lg border border-line bg-card px-2.5 text-[12.5px] text-ink focus:border-plot focus:outline-none"
                >
                  <option value="spend_desc">Highest spend</option>
                  <option value="utilization_desc">Highest utilization</option>
                  <option value="requests_desc">Most requests</option>
                  <option value="name_asc">Name A–Z</option>
                </select>

                <a
                  href={buildUsersExportCsvUrl({
                    q: debouncedPeopleQ || undefined,
                    buId: filterBuId || undefined,
                    teamId: filterTeamId || undefined,
                    role: roleFilter || undefined,
                    userStatus: accountStatusFilter === 'all' ? undefined : accountStatusFilter,
                    budgetStatus: budgetFilter === 'all' ? undefined : budgetFilter,
                    sortBy,
                  })}
                  download
                  id="people-export-csv-btn"
                  data-testid="people-export-csv-btn"
                  className="ledger-btn-secondary h-9 px-3 text-[12.5px]"
                >
                  <DownloadIcon size={13} />
                  CSV
                </a>

                {canManageUsers ? (
                  <button
                    type="button"
                    id="people-import-csv-btn"
                    data-testid="people-import-csv-btn"
                    onClick={openCsvImportModal}
                    className="ledger-btn-secondary h-9 px-3 text-[12.5px]"
                  >
                    <Upload className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Import CSV
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => void loadPeople()}
                  disabled={loadingPeople}
                  aria-label="Refresh people"
                  className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid shadow-[var(--shadow-ledger)] transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
                >
                  <RefreshCwIcon size={14} spinning={loadingPeople} />
                </button>

                {canManageUsers && manageableTeams.length > 0 && primaryOrg ? (
                  <button
                    type="button"
                    id="btn-provision-user"
                    data-testid="btn-provision-user"
                    onClick={() =>
                      setEntityDrawer({
                        kind: 'user',
                        defaultOrgId: primaryOrg.orgId,
                        defaultBuId:
                          (isBuAdmin && currentBuId) ||
                          filterBuId ||
                          manageableBusinessUnits.find((b) => b.active)?.buId ||
                          manageableBusinessUnits[0]?.buId,
                        defaultTeamId:
                          filterTeamId || activeTeamsInScope[0]?.teamId || manageableTeams[0]?.teamId,
                      })
                    }
                    className="ledger-btn-primary h-9 px-3 text-[12.5px]"
                  >
                    <UserPlus className="size-3.5" strokeWidth={2} />
                    Provision User
                  </button>
                ) : null}
              </div>
            </div>

            {/* Single-Row Inline Bulk Action Bar (shown when >= 1 user selected) */}
            {canSelectPeopleRows && selectedUserIds.size > 0 ? (
              <div
                data-testid="people-bulk-bar"
                className="flex flex-wrap items-center justify-between gap-2.5 border-b border-accent-border bg-accent-subtle/50 px-5 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full border border-accent-border bg-card px-2.5 py-0.5 font-mono-tabular text-[12px] font-semibold text-plot">
                    {selectedUserIds.size} selected
                  </span>

                  {canBulkApplyCaps ? (
                    <button
                      type="button"
                      id="bulk-set-cap-btn"
                      data-testid="bulk-set-cap-btn"
                      disabled={bulkUserBusy}
                      onClick={() => openBulkApplyForSelectedUsers(Array.from(selectedUserIds))}
                      className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                    >
                      <SlidersHorizontal className="size-3.5 text-plot" strokeWidth={1.75} />
                      Set Cap
                    </button>
                  ) : null}

                  {canManageUsers ? (
                    <>
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label="Move selected engineers to team"
                          data-testid="bulk-move-team-select"
                          value={bulkMoveTeamId}
                          onChange={(e) => setBulkMoveTeamId(e.target.value)}
                          disabled={bulkUserBusy}
                          className="h-8 max-w-[200px] rounded-lg border border-line bg-card px-2 text-[12px] text-ink focus:border-plot focus:outline-none"
                        >
                          <option value="">Move to team…</option>
                          {manageableActiveBusWithTeams.map((bu) => (
                            <optgroup key={bu.buId} label={bu.name}>
                              {bu.teams.map((t) => (
                                <option key={t.teamId} value={t.teamId}>
                                  {t.name}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        <button
                          type="button"
                          data-testid="bulk-move-team-btn"
                          disabled={!bulkMoveTeamId || bulkUserBusy}
                          onClick={() =>
                            void handleBulkUserMutation(
                              { targetTeamId: bulkMoveTeamId },
                              'Moved engineers',
                            )
                          }
                          className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                        >
                          Move
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label="Set role for selected engineers"
                          data-testid="bulk-set-role-select"
                          value={bulkSetRole}
                          onChange={(e) => setBulkSetRole(e.target.value as UserRole | '')}
                          disabled={bulkUserBusy}
                          className="h-8 rounded-lg border border-line bg-card px-2 text-[12px] text-ink focus:border-plot focus:outline-none"
                        >
                          <option value="">Set role…</option>
                          <option value="developer">Developer</option>
                          <option value="team_manager">Team Manager</option>
                          <option value="finops_viewer">FinOps Viewer</option>
                          <option value="bu_admin">BU Admin</option>
                          {isOrgAdmin ? <option value="org_admin">Org Admin</option> : null}
                        </select>
                        <button
                          type="button"
                          data-testid="bulk-set-role-btn"
                          disabled={!bulkSetRole || bulkUserBusy}
                          onClick={() =>
                            bulkSetRole
                              ? void handleBulkUserMutation(
                                  { targetRole: bulkSetRole },
                                  `Updated role to ${formatRoleLabel(bulkSetRole)}`,
                                )
                              : undefined
                          }
                          className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                        >
                          Apply Role
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {canManageUsers ? (
                    bulkConfirmStatus ? (
                      <div className="flex items-center gap-1.5 rounded-lg border border-status-blocked-border bg-card px-2.5 py-1 text-[12px]">
                        <span className="font-medium text-ink">
                          {bulkConfirmStatus === 'suspended' ? 'Suspend' : 'Offboard'}{' '}
                          {selectedUserIds.size}?
                        </span>
                        <button
                          type="button"
                          data-testid="bulk-status-confirm-btn"
                          disabled={bulkUserBusy}
                          onClick={() =>
                            void handleBulkUserMutation(
                              { targetStatus: bulkConfirmStatus },
                              bulkConfirmStatus === 'suspended'
                                ? 'Suspended engineers'
                                : 'Offboarded engineers',
                            )
                          }
                          className="inline-flex h-6 items-center gap-1 rounded-md bg-status-blocked px-2 text-[11.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                        >
                          {bulkUserBusy ? (
                            <Loader2 className="size-3 animate-spin" strokeWidth={2} />
                          ) : null}
                          Confirm
                        </button>
                        <button
                          type="button"
                          disabled={bulkUserBusy}
                          onClick={() => setBulkConfirmStatus(null)}
                          className="rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-muted hover:text-ink"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid="bulk-suspend-btn"
                          disabled={bulkUserBusy}
                          onClick={() => setBulkConfirmStatus('suspended')}
                          className="ledger-btn-secondary h-8 px-2.5 text-[12px]"
                        >
                          Suspend
                        </button>
                        <button
                          type="button"
                          data-testid="bulk-offboard-btn"
                          disabled={bulkUserBusy}
                          onClick={() => setBulkConfirmStatus('offboarded')}
                          className="ledger-btn-danger h-8 px-2.5 text-[12px]"
                        >
                          Offboard
                        </button>
                      </>
                    )
                  ) : null}
                  <button
                    type="button"
                    data-testid="bulk-clear-selection-btn"
                    disabled={bulkUserBusy}
                    onClick={() => {
                      setSelectedUserIds(new Set());
                      setBulkConfirmStatus(null);
                    }}
                    className="px-1.5 py-1 text-[12px] font-medium text-muted transition-colors hover:text-ink"
                  >
                    Clear
                  </button>
                </div>
              </div>
            ) : null}

            {loadingPeople && !peopleRes ? (
              <div className="p-6">
                <LoadingLedger rows={6} />
              </div>
            ) : !peopleRes || peopleRes.items.length === 0 ? (
              <PrelineEmptyState
                title="No matching users"
                description="No engineers matched your current account status, unit, or search criteria."
                actionLabel={hasActivePeopleFilters ? 'Reset filters' : undefined}
                onAction={
                  hasActivePeopleFilters
                    ? () => {
                        setPeopleSearch('');
                        setDebouncedPeopleQ('');
                        setFilterBuId('');
                        if (!isTeamManager) setFilterTeamId('');
                        setRoleFilter('');
                        onRoleFilterChange?.('');
                        setAccountStatusFilter('active');
                        setBudgetFilter('all');
                        setPage(1);
                      }
                    : undefined
                }
              />
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[12.5px]">
                    <thead>
                      <tr>
                        {canSelectPeopleRows ? (
                          <th className="ledger-th w-10 pl-4 pr-1">
                            <input
                              type="checkbox"
                              aria-label="Select all eligible engineers on this page"
                              data-testid="people-select-all-checkbox"
                              checked={allEligiblePageSelected}
                              disabled={eligiblePageUserIds.length === 0}
                              ref={(el) => {
                                if (el) el.indeterminate = someEligiblePageSelected;
                              }}
                              onChange={toggleAllEligibleOnPage}
                              className="size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </th>
                        ) : null}
                        <th
                          className={cn(
                            'ledger-th pr-2.5',
                            canSelectPeopleRows ? 'pl-2' : 'pl-4',
                          )}
                        >
                          Person
                        </th>
                        <th className="ledger-th px-2.5">Team / Unit</th>
                        <th className="ledger-th px-2.5">Role</th>
                        <th className="ledger-th px-2.5 text-right">MTD Spend</th>
                        <th className="ledger-th w-[116px] px-2.5">Monthly Cap</th>
                        <th className="ledger-th px-2.5">Status</th>
                        <th className="ledger-th pl-2.5 pr-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {peopleRes.items.map((u) => {
                        const isSelf = Boolean(
                          (currentUserId && u.userId === currentUserId) ||
                            (operatorEmail &&
                              u.email.trim().toLowerCase() === operatorEmail.trim().toLowerCase()),
                        );
                        const inActorScope =
                          isOrgAdmin ||
                          (isBuAdmin && (!currentBuId || u.buId === currentBuId)) ||
                          (isTeamManager && Boolean(userTeamId) && u.teamId === userTeamId);
                        const isProtectedHigherRole = isBuAdmin && u.role === 'org_admin';

                        const canEditUserCap =
                          roleCaps.canEditMemberCaps &&
                          inActorScope &&
                          !isProtectedHigherRole &&
                          (!isSelf || isOrgAdmin);
                        const canManageThisUser =
                          roleCaps.canManageUsers &&
                          inActorScope &&
                          !isSelf &&
                          !isProtectedHigherRole;
                        const canEmergencyTopUpUser =
                          roleCaps.canIssueEmergencyTopUp &&
                          inActorScope &&
                          !isProtectedHigherRole &&
                          (!isSelf || isOrgAdmin);
                        const canRequestTopUpUser =
                          !isFinopsViewer &&
                          !canEmergencyTopUpUser &&
                          isTeamManager &&
                          inActorScope;
                        const userIsLocal = isLocalProvider(u.idpProvider);
                        const isSelected = selectedUserIds.has(u.userId);
                        const parentCapNote = describeParentCap(u, capUsageByScopeId);
                        const isLastActiveOrgAdmin =
                          u.role === 'org_admin' &&
                          u.userStatus === 'active' &&
                          activeOrgAdminCount !== null &&
                          activeOrgAdminCount <= 1;

                        return (
                          <tr
                            key={u.userId}
                            className={cn(
                              'transition-colors hover:bg-surface-hover',
                              isSelected && 'bg-accent-subtle/35',
                            )}
                          >
                            {canSelectPeopleRows ? (
                              <td className="w-10 pl-4 pr-1 py-3">
                                <input
                                  type="checkbox"
                                  aria-label={`Select ${u.displayName}`}
                                  data-testid={`people-select-row-${u.userId}`}
                                  checked={isSelected}
                                  disabled={!canSelectUserRow(u)}
                                  title={
                                    isSelf
                                      ? 'You cannot bulk-modify your own account'
                                      : isProtectedHigherRole
                                        ? 'Org Admin accounts require an Org Admin'
                                        : !inActorScope
                                          ? 'Outside your Business Unit scope'
                                          : undefined
                                  }
                                  onChange={() => toggleRowSelection(u.userId)}
                                  className="size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                                />
                              </td>
                            ) : null}
                            <td
                              className={cn(
                                'pr-2.5 py-3',
                                canSelectPeopleRows ? 'pl-2' : 'pl-4',
                              )}
                            >
                              <div className="flex min-w-0 items-center gap-2">
                                <span
                                  aria-hidden="true"
                                  className="grid size-7 shrink-0 place-items-center rounded-full border border-line bg-well text-[11px] font-semibold text-ink"
                                >
                                  {getInitials(u.displayName, u.email)}
                                </span>
                                <div className="min-w-0">
                                  <p className="max-w-[190px] truncate font-medium text-ink">
                                    {u.displayName}
                                  </p>
                                  <p
                                    title={u.email}
                                    className="max-w-[190px] truncate font-mono-tabular text-[11px] text-muted"
                                  >
                                    {u.email}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="px-2.5 py-3">
                              <span
                                title={u.teamName}
                                className="inline-block max-w-[180px] truncate rounded-md border border-line bg-paper px-2 py-0.5 text-[11.5px] font-medium text-ink"
                              >
                                {u.teamName}
                              </span>
                              <p
                                title={u.buName}
                                className="mt-0.5 max-w-[180px] truncate text-[11px] text-muted"
                              >
                                {u.buName}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 text-[12px] text-mid">
                              <p className="font-medium text-ink">{formatRoleLabel(u.role)}</p>
                              <div className="mt-1 flex items-center gap-1.5">
                                <span
                                  title={formatIdpProviderLabel(u.idpProvider)}
                                  className="inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 text-[10px] font-medium text-muted"
                                >
                                  {formatCompactAuthSource(u.idpProvider)}
                                </span>
                                {userIsLocal ? (
                                  <span
                                    title={
                                      u.hasLocalPassword
                                        ? 'Local sign-in password configured'
                                        : 'No local password set yet'
                                    }
                                    className={cn(
                                      'inline-flex items-center gap-1 text-[10px] font-medium',
                                      u.hasLocalPassword ? 'text-positive' : 'text-status-alert',
                                    )}
                                  >
                                    <span
                                      aria-hidden="true"
                                      className={cn(
                                        'size-1.5 rounded-full',
                                        u.hasLocalPassword ? 'bg-positive' : 'bg-status-alert',
                                      )}
                                    />
                                    {u.hasLocalPassword ? 'Password set' : 'No password'}
                                  </span>
                                ) : null}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-2.5 py-3 text-right font-mono-tabular">
                              <p
                                title={formatUsdSubtitle(u.monthlySpendUsd, 2) ?? undefined}
                                className="font-semibold text-ink"
                              >
                                {formatSpendPrecise(u.monthlySpendUsd)}
                              </p>
                              <p className="text-[11px] text-muted">
                                {u.requestCount.toLocaleString('en-US')} reqs
                              </p>
                            </td>
                            <td className="w-[116px] px-2.5 py-3">
                              {u.monthlyUncapped || u.policy.monthlyUncapped ? (
                                <>
                                  <div className="font-mono-tabular text-[11px] text-mid">No cap</div>
                                  <div
                                    aria-label="Uncapped monthly budget"
                                    className="mt-1 h-2 w-full rounded-full bg-well"
                                  />
                                </>
                              ) : (
                                <>
                                  <div className="flex justify-between font-mono-tabular text-[11px]">
                                    <span className="text-muted">
                                      {formatDisplayCurrency(u.effectiveLimitUsd, {
                                        decimals: 0,
                                      })}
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
                            <td className="px-2.5 py-3">
                              <div className="flex flex-col items-start gap-1">
                                {u.userStatus === 'active' ? (
                                  <>
                                    <BudgetStatusTag status={u.status} />
                                    {parentCapNote ? (
                                      <span
                                        data-testid={`people-parent-cap-${u.userId}`}
                                        className={cn(
                                          'text-[11.5px] font-medium',
                                          u.effectiveStatus === 'blocked'
                                            ? 'text-status-blocked'
                                            : u.effectiveStatus === 'downgraded'
                                              ? 'text-status-downgraded'
                                              : 'text-status-alert',
                                        )}
                                      >
                                        {parentCapNote}
                                      </span>
                                    ) : null}
                                  </>
                                ) : (
                                  <UserStatusTag status={u.userStatus} />
                                )}
                              </div>
                            </td>
                            <td className="whitespace-nowrap pl-2.5 pr-4 py-3 text-right">
                              <div className="inline-flex items-center gap-0.5 whitespace-nowrap">
                                {onInspectUsage ? (
                                  <button
                                    type="button"
                                    onClick={() => onInspectUsage('user', u.userId)}
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-plot transition-colors hover:bg-accent-subtle"
                                  >
                                    Usage
                                  </button>
                                ) : null}
                                {canManageThisUser ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setEntityDrawer({ kind: 'edit-user', user: u })
                                    }
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                                  >
                                    Edit
                                  </button>
                                ) : null}
                                {canEditUserCap ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const parentTeam = allTeams.find(
                                        (t) => t.teamId === u.teamId,
                                      );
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
                                        ancestorAllowedModels: buildAncestorAllowedModels(
                                          'user',
                                          u.buId,
                                          u.teamId,
                                        ),
                                      });
                                    }}
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                                  >
                                    Cap
                                  </button>
                                ) : null}
                                {canEmergencyTopUpUser || canRequestTopUpUser ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setTopUpTarget({
                                        mode: canEmergencyTopUpUser ? 'emergency' : 'request',
                                        scopeType: 'user',
                                        scopeId: u.userId,
                                        scopeName: u.displayName,
                                        targetUserRole: u.role,
                                        requesterUserId: currentUserId ?? undefined,
                                        monthlySpendUsd: u.monthlySpendUsd,
                                        effectiveLimitUsd: u.effectiveLimitUsd,
                                        monthlyUncapped:
                                          u.monthlyUncapped || u.policy.monthlyUncapped,
                                        activeTopupUsd: u.activeTopupUsd,
                                        status: u.effectiveStatus ?? u.status,
                                      })
                                    }
                                    className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                                  >
                                    Top-up
                                  </button>
                                ) : null}
                                {canManageThisUser ? (
                                  <>
                                    {u.userStatus === 'active' ? (
                                      <button
                                        type="button"
                                        disabled={busyUserId === u.userId}
                                        onClick={() => setConfirmOffboardUser(u)}
                                        className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-status-blocked transition-colors hover:bg-status-blocked-bg disabled:opacity-45"
                                      >
                                        Offboard
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={busyUserId === u.userId}
                                        onClick={() => void handleReactivateUser(u)}
                                        className="whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] font-medium text-positive transition-colors hover:bg-positive-soft disabled:opacity-45"
                                      >
                                        Reactivate
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      data-testid={`btn-delete-user-${u.userId}`}
                                      aria-label="Delete user"
                                      title={
                                        isLastActiveOrgAdmin
                                          ? 'Cannot delete the only active Org Admin'
                                          : `Permanently delete ${u.displayName}`
                                      }
                                      disabled={isLastActiveOrgAdmin || busyUserId === u.userId}
                                      onClick={() => setDeleteTarget({ kind: 'user', user: u })}
                                      className="ml-0.5 inline-grid size-7 place-items-center rounded-md text-muted transition-colors hover:bg-status-blocked-bg hover:text-status-blocked disabled:cursor-not-allowed disabled:opacity-35"
                                    >
                                      <Trash2 className="size-3.5" strokeWidth={1.75} />
                                    </button>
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

                {/* Preline Admin < 1 of N > Pagination Footer */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-card px-5 py-3 text-[12.5px] text-mid">
                  <span className="font-mono-tabular">
                    Showing{' '}
                    <strong className="font-semibold text-ink">
                      {peopleFrom.toLocaleString('en-US')}
                    </strong>
                    –
                    <strong className="font-semibold text-ink">
                      {peopleTo.toLocaleString('en-US')}
                    </strong>{' '}
                    of{' '}
                    <strong className="font-semibold text-ink">
                      {peopleRes.total.toLocaleString('en-US')}
                    </strong>{' '}
                    people
                  </span>

                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-[12px] text-muted">
                      <span>Rows</span>
                      <select
                        aria-label="Rows per page"
                        value={peopleRes.pageSize}
                        onChange={(e) => {
                          setPageSize(Number(e.target.value));
                          setPage(1);
                        }}
                        className="h-8 rounded-lg border border-line bg-card px-2 font-mono-tabular text-[12px] text-ink focus:border-plot focus:outline-none"
                      >
                        <option value={25}>25</option>
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                      </select>
                    </label>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={peopleRes.page <= 1}
                        onClick={() => setPage(Math.max(1, peopleRes.page - 1))}
                        aria-label="Previous page"
                        className="grid size-8 place-items-center rounded-lg border border-line bg-card text-ink transition-colors hover:bg-well disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <ChevronLeft className="size-3.5" strokeWidth={1.75} />
                      </button>
                      <span className="inline-flex h-8 min-w-8 items-center justify-center rounded-lg border border-line bg-paper px-2.5 font-mono-tabular text-[12px] font-semibold text-ink">
                        {peopleRes.page}
                      </span>
                      <span className="text-[12px] text-muted">
                        of{' '}
                        <span className="font-mono-tabular text-mid">
                          {Math.max(1, peopleRes.totalPages)}
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={peopleRes.page >= peopleRes.totalPages}
                        onClick={() =>
                          setPage(Math.min(peopleRes.totalPages, peopleRes.page + 1))
                        }
                        aria-label="Next page"
                        className="grid size-8 place-items-center rounded-lg border border-line bg-card text-ink transition-colors hover:bg-well disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <ChevronRight className="size-3.5" strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      ) : (
        /* TAB 3: Top-Up Approvals Queue */
        <TopUpsPage
          operatorEmail={operatorEmail}
          userRole={effectiveRole}
          isOrgAdmin={isOrgAdmin}
          currentUserId={currentUserId}
          currentBuId={currentBuId}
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
        organizations={drawerOrganizations}
        actorRole={effectiveRole}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        onClose={() => setEntityDrawer(null)}
        onSaved={() => {
          void loadStructure(true);
          if (activeTab === 'people') {
            void loadPeople();
            void loadActiveOrgAdminCount();
          }
        }}
      />

      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={() => {
          setSelectedUserIds(new Set());
          void loadStructure(true);
          if (activeTab === 'people') {
            void loadPeople();
            void loadActiveOrgAdminCount();
          }
        }}
      />

      <AssignMembersDrawer
        target={assignTarget}
        isOrgAdmin={isOrgAdmin}
        isBuAdmin={isBuAdmin}
        currentBuId={currentBuId}
        onClose={() => setAssignTarget(null)}
        onAssigned={() => {
          void loadStructure(true);
          if (activeTab === 'people') {
            void loadPeople();
            void loadActiveOrgAdminCount();
          }
        }}
      />

      <TopUpDrawer
        target={topUpTarget}
        userRole={effectiveRole}
        currentUserId={currentUserId}
        currentBuId={currentBuId}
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
        <form id="bulk-apply-form" onSubmit={handleBulkApplySubmit} className="space-y-5">
          {/* Notion-Style PropertyGridRow Summary Header */}
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-1.5">
            <PropertyGridRow icon={<Layers className="size-3.5" />} label="Scope">
              <span className="font-medium text-ink">{bulkTargetLabel}</span>
            </PropertyGridRow>
            <PropertyGridRow icon={<DollarSign className="size-3.5" />} label="Monthly Cap">
              <span className="font-mono-tabular font-semibold text-ink">
                {bulkMonthlyUncapped
                  ? 'Uncapped (inherit parent)'
                  : formatCurrency(Number(bulkMonthlyUsd) || 0, 0)}
              </span>
            </PropertyGridRow>
            <PropertyGridRow icon={<SlidersHorizontal className="size-3.5" />} label="Daily Cap">
              <span className="font-mono-tabular text-mid">
                {bulkDailyCapMode === 'keep'
                  ? 'Keep existing per user'
                  : bulkDailyCapMode === 'remove'
                    ? 'Remove daily cap'
                    : `${formatCurrency(Number(bulkDailyUsd) || 0, 0)} / day`}
              </span>
            </PropertyGridRow>
            <PropertyGridRow
              icon={<ShieldCheck className="size-3.5" />}
              label="Guardrail Status"
            >
              {bulkPreview ? (
                <StatusTag
                  label={`Dry-run ready · ${pluralize(bulkPreview.affectedCount ?? bulkPreview.affectedUserCount ?? 0, 'user')}`}
                  tone="cobalt"
                  mono
                />
              ) : (
                <StatusTag label="Preview required" tone="neutral" />
              )}
            </PropertyGridRow>
          </div>

          {bulkError ? (
            <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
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
                const next = e.target.value as 'selected_users' | 'users_in_team' | 'users_in_bu';
                setBulkTargetType(next);
                setBulkPreview(null);
                if (next === 'users_in_team') {
                  setBulkParentId(
                    isTeamManager && userTeamId
                      ? userTeamId
                      : (manageableTeams[0]?.teamId ?? ''),
                  );
                } else if (next === 'users_in_bu') {
                  setBulkParentId(manageableBusinessUnits[0]?.buId ?? '');
                }
              }}
              className="ledger-input"
            >
              {bulkSelectedUserIds.length > 0 ? (
                <option value="selected_users">
                  Selected engineers ({bulkSelectedUserIds.length})
                </option>
              ) : null}
              <option value="users_in_team">All active users in a Team</option>
              {!isTeamManager ? (
                <option value="users_in_bu">All active users in a Business Unit</option>
              ) : null}
            </select>
          </div>

          {bulkTargetType === 'selected_users' ? (
            <div
              data-testid="bulk-selected-users-summary"
              className="rounded-xl border border-line bg-paper/60 px-3.5 py-3 text-xs"
            >
              <p className="font-medium text-ink">
                Targeting {pluralize(bulkSelectedUserIds.length, 'selected engineer')}
              </p>
              {bulkSelectedUserSamples.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {bulkSelectedUserSamples.slice(0, 5).map((su) => (
                    <span
                      key={su.userId}
                      className="rounded-full border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-mid"
                    >
                      {su.displayName}
                    </span>
                  ))}
                  {bulkSelectedUserIds.length > 5 ? (
                    <span className="rounded-full bg-well px-2 py-0.5 font-mono-tabular text-[11px] text-muted">
                      +{bulkSelectedUserIds.length - 5} more
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div>
              <label htmlFor="bulk-parent-id" className="ledger-label">
                {bulkTargetType === 'users_in_team' ? 'Team' : 'Business Unit'}
              </label>
              <select
                id="bulk-parent-id"
                aria-label={
                  bulkTargetType === 'users_in_team'
                    ? 'Select target team'
                    : 'Select target business unit'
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
                  ? manageableTeams
                      .filter((t) => !isTeamManager || t.teamId === userTeamId)
                      .map((t) => (
                        <option key={t.teamId} value={t.teamId}>
                          {t.name} ({t.buName} · {pluralize(t.userCount, 'member')})
                        </option>
                      ))
                  : manageableBusinessUnits.map((b) => (
                      <option key={b.buId} value={b.buId}>
                        {b.name} ({pluralize(b.teamCount, 'team')} · {pluralize(b.userCount, 'user')})
                      </option>
                    ))}
              </select>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="bulk-monthly" className="ledger-label">
                Monthly Ceiling (USD)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-mid">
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
          <div className="space-y-2.5 rounded-xl border border-line bg-paper/60 p-3.5">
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
                        ? 'border-plot bg-accent-subtle/60 shadow-xs'
                        : 'border-line bg-card hover:bg-surface-hover',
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
                <span className="font-semibold text-ink">Dry-Run Impact Preview</span>
                <span className="rounded-full border border-accent-border bg-card px-2.5 py-0.5 font-mono-tabular text-[11px] font-semibold text-plot">
                  {pluralize(
                    bulkPreview.affectedCount ?? bulkPreview.affectedUserCount ?? 0,
                    'active user',
                  )}
                </span>
              </div>

              {(bulkPreview.customCapsOverriddenCount ?? 0) > 0 ? (
                <p className="rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-3 py-2 text-[11.5px] text-status-alert">
                  <strong>
                    {pluralize(bulkPreview.customCapsOverriddenCount ?? 0, 'user')}
                  </strong>{' '}
                  currently have custom caps that will be overwritten by this change.
                </p>
              ) : null}

              {bulkPreview.sampleUsers && bulkPreview.sampleUsers.length > 0 ? (
                <div className="space-y-1.5">
                  <span className="text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                    Sample Changes (up to 10 users)
                  </span>
                  <ul className="divide-y divide-line rounded-lg border border-line bg-card">
                    {bulkPreview.sampleUsers.slice(0, 6).map((su) => (
                      <li
                        key={su.userId}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 font-mono-tabular text-[11px]"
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
                <p className="text-[11.5px] text-mid">No active users match this scope.</p>
              )}
            </div>
          ) : null}
        </form>
      </SlideOverDrawer>

      {/* Bulk CSV User Import Modal */}
      {csvImportOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="csv-import-modal-title"
          data-testid="people-csv-import-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[2px] dark:bg-black/65"
          onClick={() => !csvImporting && !csvPreviewing && setCsvImportOpen(false)}
        >
          <div
            className="preline-card w-full max-w-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div>
                <h2 id="csv-import-modal-title" className="text-[15px] font-semibold text-ink">
                  Import Users via CSV
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  Columns:{' '}
                  <code className="font-mono-tabular text-mid">
                    email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit
                  </code>
                </p>
              </div>
              <button
                type="button"
                aria-label="Close CSV import dialog"
                disabled={csvImporting || csvPreviewing}
                onClick={() => setCsvImportOpen(false)}
                className="rounded-md p-1 text-muted hover:bg-well hover:text-ink disabled:opacity-50"
              >
                <X className="size-4" strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4 p-5">
              {csvError ? (
                <div
                  role="alert"
                  data-testid="csv-import-error"
                  className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  {csvError}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    ref={csvFileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    onChange={(e) => void handleCsvFileChange(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    data-testid="btn-csv-upload-file"
                    onClick={() => csvFileInputRef.current?.click()}
                    className="ledger-btn-secondary h-8 px-2.5 text-xs"
                  >
                    <Upload className="size-3.5" aria-hidden="true" />
                    Upload .csv File
                  </button>
                  <button
                    type="button"
                    data-testid="btn-csv-insert-sample"
                    onClick={handleInsertSampleCsv}
                    className="text-xs font-medium text-plot hover:underline"
                  >
                    Insert sample rows
                  </button>
                </div>
                <span className="text-[11px] text-muted">Up to 5,000 rows per batch</span>
              </div>

              <div>
                <label htmlFor="csv-import-textarea" className="sr-only">
                  CSV content
                </label>
                <textarea
                  id="csv-import-textarea"
                  data-testid="csv-import-textarea"
                  rows={7}
                  value={csvText}
                  onChange={(e) => {
                    setCsvText(e.target.value);
                    setCsvPreview(null);
                  }}
                  placeholder={
                    'email,displayName,teamId,role,monthlyUsdLimit,dailyUsdLimit\nalex@company.com,Alex Chen,team-platform,developer,200,25'
                  }
                  className="ledger-input font-mono-tabular text-[11.5px] leading-relaxed"
                />
              </div>

              {csvPreview ? (
                <div
                  data-testid="csv-import-preview"
                  className="space-y-3 rounded-xl border border-accent-border bg-accent-subtle/35 p-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-ink">Dry-Run Validation Summary</span>
                    <span className="font-mono-tabular text-[11px] text-mid">
                      {pluralize(csvPreview.totalRows, 'data row')} scanned
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2.5 text-center">
                    <div className="rounded-lg border border-line bg-card px-3 py-2">
                      <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                        Create
                      </p>
                      <p className="mt-0.5 font-mono-tabular text-base font-semibold text-positive">
                        {csvPreview.created}
                      </p>
                    </div>
                    <div className="rounded-lg border border-line bg-card px-3 py-2">
                      <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                        Update
                      </p>
                      <p className="mt-0.5 font-mono-tabular text-base font-semibold text-plot">
                        {csvPreview.updated}
                      </p>
                    </div>
                    <div className="rounded-lg border border-line bg-card px-3 py-2">
                      <p className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                        Skipped
                      </p>
                      <p
                        className={cn(
                          'mt-0.5 font-mono-tabular text-base font-semibold',
                          csvPreview.skipped > 0 ? 'text-status-alert' : 'text-mid',
                        )}
                      >
                        {csvPreview.skipped}
                      </p>
                    </div>
                  </div>

                  {csvPreview.errors.length > 0 ? (
                    <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-status-alert-border bg-card p-2.5 font-mono-tabular text-[11px]">
                      {csvPreview.errors.slice(0, 20).map((errItem, idx) => (
                        <p key={`${errItem.row}-${idx}`} className="text-status-alert">
                          Row {errItem.row}
                          {errItem.email ? ` (${errItem.email})` : ''}: {errItem.message}
                        </p>
                      ))}
                      {csvPreview.errors.length > 20 ? (
                        <p className="text-muted">
                          …and {csvPreview.errors.length - 20} more validation warnings
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/60 px-5 py-3.5">
              <button
                type="button"
                disabled={csvPreviewing || csvImporting}
                onClick={() => setCsvImportOpen(false)}
                className="ledger-btn-secondary text-xs"
              >
                Cancel
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  id="btn-csv-dryrun"
                  data-testid="btn-csv-dryrun"
                  disabled={csvPreviewing || csvImporting || !csvText.trim()}
                  onClick={() => void handleCsvDryRunPreview()}
                  className="ledger-btn-secondary text-xs"
                >
                  {csvPreviewing ? 'Validating…' : 'Dry-Run Preview'}
                </button>
                <button
                  type="button"
                  id="btn-csv-confirm-import"
                  data-testid="btn-csv-confirm-import"
                  disabled={
                    csvImporting ||
                    csvPreviewing ||
                    !csvPreview ||
                    csvPreview.created + csvPreview.updated === 0
                  }
                  onClick={() => void handleCsvConfirmImport()}
                  className="ledger-btn-primary text-xs"
                >
                  {csvImporting ? 'Importing…' : 'Confirm Import'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Explicit Offboard Confirmation Modal */}
      {confirmOffboardUser ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="offboard-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[2px] dark:bg-black/65"
        >
          <div className="preline-card w-full max-w-md space-y-4 p-6">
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
            <div className="flex justify-end gap-2 border-t border-line pt-3">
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
