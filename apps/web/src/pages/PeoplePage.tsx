import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  IdpSourceConfig,
  ModelCatalogEntry,
  PaginatedUsersResponse,
  UserRole,
} from '@agy/shared';
import { Search, X } from 'lucide-react';
import {
  buildUsersExportCsvUrl,
  bulkAssignUsers,
  getIdpSources,
  getModels,
  getOpsSettings,
  getPaginatedUsers,
  revokeUser,
  updateUser,
  type PaginatedUsersParams,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { BulkApplyCapDrawer } from '../components/budgets/BulkApplyCapDrawer';
import {
  buildAncestorAllowedModels,
  describeAbnormalBudgetStatus,
  describeParentCap,
  formatCapMoney,
  formatTableMoney,
  type DirectoryPerson,
  type FlatTeam,
} from '../components/budgets/budgetsUtils';
import { CreateEntityDrawer, type EntityDrawerState } from '../components/CreateEntityDrawer';
import { UserIdentitiesDrawer } from '../components/identity/UserIdentitiesDrawer';
import { PaginationBar } from '../components/PaginationBar';
import { PolicyDrawer, type PolicyTarget } from '../components/PolicyDrawer';
import { PeopleCsvImportDialog } from '../components/people/PeopleCsvImportDialog';
import { ScopeDeleteModal, type ScopeDeleteTarget } from '../components/ScopeDeleteModal';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import { Dialog } from '../components/ui/Dialog';
import { MenuButton, type MenuItem } from '../components/ui/Menu';
import { EmptyNote, LoadError, PageHeader, Skeleton } from '../components/ui/Page';
import { useRoute } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import { formatRoleLabel, formatUsdSubtitle, pluralize } from '../utils/format';

type PeopleStatusFilter =
  | 'all'
  | 'active'
  | 'near_cap'
  | 'cheaper_model'
  | 'stopped'
  | 'suspended'
  | 'offboarded'
  | 'conflict';

type PeopleSort = NonNullable<PaginatedUsersParams['sortBy']>;

const VALID_ROLES = new Set<UserRole>([
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
]);

const VALID_SORTS = new Set<PeopleSort>([
  'spend_desc',
  'utilization_desc',
  'requests_desc',
  'name_asc',
]);

function parsePeopleStatus(raw?: string): PeopleStatusFilter {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'active':
      return 'active';
    case 'near_cap':
    case 'alert':
      return 'near_cap';
    case 'cheaper_model':
    case 'downgraded':
      return 'cheaper_model';
    case 'stopped':
    case 'blocked':
      return 'stopped';
    case 'suspended':
      return 'suspended';
    case 'offboarded':
    case 'left':
      return 'offboarded';
    case 'conflict':
      return 'conflict';
    default:
      return 'all';
  }
}

function parsePeopleRole(raw?: string): UserRole | '' {
  return raw && VALID_ROLES.has(raw as UserRole) ? (raw as UserRole) : '';
}

function parsePeopleSort(raw?: string): PeopleSort {
  return raw && VALID_SORTS.has(raw as PeopleSort) ? (raw as PeopleSort) : 'spend_desc';
}

function statusToApiParams(
  status: PeopleStatusFilter,
): Pick<PaginatedUsersParams, 'userStatus' | 'budgetStatus' | 'hasConflict'> {
  switch (status) {
    case 'active':
      return { userStatus: 'active' };
    case 'near_cap':
      return { userStatus: 'active', budgetStatus: 'alert' };
    case 'cheaper_model':
      return { userStatus: 'active', budgetStatus: 'downgraded' };
    case 'stopped':
      return { userStatus: 'active', budgetStatus: 'blocked' };
    case 'suspended':
      return { userStatus: 'suspended' };
    case 'offboarded':
      return { userStatus: 'offboarded' };
    case 'conflict':
      return { hasConflict: true };
    case 'all':
    default:
      return {};
  }
}

type ConfirmAction =
  | { kind: 'single_suspend'; user: DirectoryPerson }
  | { kind: 'single_offboard'; user: DirectoryPerson }
  | { kind: 'bulk_status'; status: 'suspended' | 'offboarded'; count: number }
  | null;

export function PeoplePage() {
  const { route, navigate, setParams } = useRoute();
  const {
    role,
    can,
    userId: currentUserId,
    email: operatorEmail,
    buId: currentBuId,
    teamId: userTeamId,
    capabilities,
    tree,
    reloadTree,
    refreshInbox,
  } = useSession();
  const { pushToast } = useToast();

  const isOrgAdmin = role === 'org_admin';
  const isBuAdmin = role === 'bu_admin';
  const isTeamManager = role === 'team_manager';
  const isFinopsViewer = role === 'finops_viewer';
  const canManageUsers = can.canManageUsers;
  const canBulkApplyCaps = can.canEditMemberCaps;
  const canViewIdentity = can.canManageIdentityAndSync || can.canViewIdentityReadOnly;
  const canSelectPeopleRows = canManageUsers || canBulkApplyCaps;

  // URL-backed filters
  const urlQ = route.params.q ?? '';
  const urlRole = parsePeopleRole(route.params.role);
  const urlStatus = parsePeopleStatus(route.params.status);
  const urlSort = parsePeopleSort(route.params.action);
  const urlScopeType = route.params.scopeType;
  const urlScopeId = route.params.scopeId;

  const primaryOrg = tree?.organizations[0] ?? null;
  const businessUnits = useMemo(() => primaryOrg?.businessUnits ?? [], [primaryOrg]);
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
  const manageableActiveBusWithTeams = useMemo(
    () =>
      manageableUnits
        .filter((bu) => bu.active)
        .map((bu) => ({
          buId: bu.buId,
          name: bu.name,
          teams: bu.teams.filter((t) => t.active),
        }))
        .filter((bu) => bu.teams.length > 0),
    [manageableUnits],
  );
  const drawerOrganizations = useMemo(() => {
    const orgs = tree?.organizations ?? [];
    if (!isBuAdmin || !currentBuId) return orgs;
    return orgs.map((org) => ({
      ...org,
      businessUnits: org.businessUnits.filter((bu) => bu.buId === currentBuId),
    }));
  }, [tree, isBuAdmin, currentBuId]);

  const capUsageByScopeId = useMemo(() => {
    const map = new Map<string, number>();
    if (primaryOrg) map.set(primaryOrg.orgId, primaryOrg.utilizationPct);
    for (const bu of businessUnits) map.set(bu.buId, bu.utilizationPct);
    for (const tm of allTeams) map.set(tm.teamId, tm.utilizationPct);
    return map;
  }, [primaryOrg, businessUnits, allTeams]);

  // Resolve unit/team filter from URL (?scopeType=bu|team&scopeId=...)
  const filterTeamId = useMemo(() => {
    if (isTeamManager && userTeamId) return userTeamId;
    return urlScopeType === 'team' && urlScopeId ? urlScopeId : '';
  }, [isTeamManager, userTeamId, urlScopeType, urlScopeId]);

  const filterBuId = useMemo(() => {
    if (isTeamManager) return '';
    if (isBuAdmin && currentBuId) return currentBuId;
    if (urlScopeType === 'bu' && urlScopeId) return urlScopeId;
    if (urlScopeType === 'team' && urlScopeId) {
      return allTeams.find((t) => t.teamId === urlScopeId)?.buId ?? '';
    }
    return '';
  }, [isTeamManager, isBuAdmin, currentBuId, urlScopeType, urlScopeId, allTeams]);

  const teamFilterOptions = useMemo(() => {
    if (isBuAdmin && currentBuId) return manageableTeams;
    if (filterBuId) return allTeams.filter((t) => t.buId === filterBuId);
    return allTeams;
  }, [isBuAdmin, currentBuId, manageableTeams, filterBuId, allTeams]);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [reloadTick, setReloadTick] = useState(0);

  const [data, setData] = useState<PaginatedUsersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Selection state (stores user objects so bulk cap preview has names)
  const [selectedUsersMap, setSelectedUsersMap] = useState<Map<string, DirectoryPerson>>(
    () => new Map(),
  );
  const [bulkMoveTeamId, setBulkMoveTeamId] = useState('');
  const [bulkSetRole, setBulkSetRole] = useState<UserRole | ''>('');
  const [actionBusy, setActionBusy] = useState(false);

  // Lazy-loaded metadata for drawers
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [orgTimezone, setOrgTimezone] = useState('UTC');
  const policyMetaLoadedRef = useRef(false);
  const [idpSources, setIdpSources] = useState<IdpSourceConfig[]>([]);
  const idpSourcesLoadedRef = useRef(false);

  // Drawers & dialogs
  const [policyTarget, setPolicyTarget] = useState<PolicyTarget | null>(null);
  const [entityDrawer, setEntityDrawer] = useState<EntityDrawerState>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScopeDeleteTarget>(null);
  const [identitiesUser, setIdentitiesUser] = useState<DirectoryPerson | null>(null);
  const [bulkCapOpen, setBulkCapOpen] = useState(false);
  const [bulkCapUsers, setBulkCapUsers] = useState<DirectoryPerson[]>([]);
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);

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
      }, 220);
    },
    [setParams],
  );

  // Reset pagination and selection when filters change
  useEffect(() => {
    setPage(1);
    setSelectedUsersMap(new Map());
  }, [urlQ, urlRole, urlStatus, urlSort, urlScopeType, urlScopeId]);

  useEffect(() => {
    setSelectedUsersMap(new Map());
  }, [page, pageSize]);

  const queryParams = useMemo<PaginatedUsersParams>(() => {
    const statusParams = statusToApiParams(urlStatus);
    return {
      q: urlQ || undefined,
      buId: urlScopeType === 'bu' && urlScopeId ? urlScopeId : undefined,
      teamId: filterTeamId || undefined,
      role: urlRole || undefined,
      ...statusParams,
      sortBy: urlSort,
      page,
      pageSize,
    };
  }, [urlQ, urlScopeType, urlScopeId, filterTeamId, urlRole, urlStatus, urlSort, page, pageSize]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    getPaginatedUsers(queryParams, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
      })
      .catch((err) => {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load people directory');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [queryParams, reloadTick]);

  const ensurePolicyMetadata = useCallback(() => {
    if (policyMetaLoadedRef.current) return;
    policyMetaLoadedRef.current = true;
    getModels()
      .then((list) => setModels(list))
      .catch(() => {
        // Fallback labels handle missing catalog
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

  const openIdentitiesDrawer = useCallback(
    (person: DirectoryPerson) => {
      if (canViewIdentity && !idpSourcesLoadedRef.current) {
        idpSourcesLoadedRef.current = true;
        getIdpSources()
          .then((list) => setIdpSources(list))
          .catch(() => {
            // Drawer still works using link metadata
          });
      }
      setIdentitiesUser(person);
    },
    [canViewIdentity],
  );

  const refreshAfterMutation = useCallback(
    async (withInbox = true) => {
      setReloadTick((n) => n + 1);
      await reloadTree();
      if (withInbox) refreshInbox();
    },
    [reloadTree, refreshInbox],
  );

  const canSelectUserRow = useCallback(
    (u: DirectoryPerson) => {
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
        (canManageUsers || canBulkApplyCaps) &&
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
      canManageUsers,
      canBulkApplyCaps,
    ],
  );

  const eligiblePageUsers = useMemo(
    () => (data?.items ?? []).filter((u) => canSelectUserRow(u)),
    [data?.items, canSelectUserRow],
  );
  const allEligibleSelected =
    eligiblePageUsers.length > 0 &&
    eligiblePageUsers.every((u) => selectedUsersMap.has(u.userId));
  const someEligibleSelected =
    eligiblePageUsers.some((u) => selectedUsersMap.has(u.userId)) && !allEligibleSelected;

  function toggleRowSelection(u: DirectoryPerson) {
    setSelectedUsersMap((prev) => {
      const next = new Map(prev);
      if (next.has(u.userId)) next.delete(u.userId);
      else next.set(u.userId, u);
      return next;
    });
  }

  function toggleAllEligibleOnPage() {
    setSelectedUsersMap((prev) => {
      const next = new Map(prev);
      if (allEligibleSelected) {
        for (const u of eligiblePageUsers) next.delete(u.userId);
      } else {
        for (const u of eligiblePageUsers) next.set(u.userId, u);
      }
      return next;
    });
  }

  async function handleBulkAssign(
    payload:
      | { targetTeamId: string }
      | { targetRole: UserRole }
      | { targetStatus: 'suspended' | 'offboarded' },
    titlePrefix: string,
  ) {
    const userIds = Array.from(selectedUsersMap.keys());
    if (userIds.length === 0) return;
    setActionBusy(true);
    try {
      const res = await bulkAssignUsers({ userIds, ...payload });
      if (res.updatedCount === 0 && res.skippedCount > 0) {
        pushToast({
          variant: 'warning',
          title: 'No people were updated',
          description:
            res.skippedReasons[0]?.reason ??
            `${pluralize(res.skippedCount, 'person', 'people')} skipped.`,
        });
      } else {
        pushToast({
          variant: res.skippedCount > 0 ? 'warning' : 'success',
          title: `${titlePrefix} (${pluralize(res.updatedCount, 'person', 'people')})`,
          description:
            res.skippedCount > 0
              ? `${pluralize(res.skippedCount, 'person', 'people')} skipped (${res.skippedReasons[0]?.reason ?? 'restricted'}).`
              : 'Changes apply right away.',
        });
      }
      setSelectedUsersMap(new Map());
      setBulkMoveTeamId('');
      setBulkSetRole('');
      setConfirmAction(null);
      await refreshAfterMutation(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update selected people',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSingleSuspend(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      await updateUser(user.userId, { status: 'suspended' });
      pushToast({
        variant: 'warning',
        title: `Suspended ${user.displayName}`,
        description: 'Their access is paused. You can restore access any time.',
      });
      setConfirmAction(null);
      await refreshAfterMutation(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not suspend access',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSingleOffboard(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Marked as left company from People',
        offboard: true,
      });
      pushToast({
        variant: 'warning',
        title: `Marked ${user.displayName} as left the company`,
        description:
          res.revokedKeysCount > 0
            ? `Revoked ${pluralize(res.revokedKeysCount, 'active key')}. Past spend stays in reports.`
            : 'Access stopped and past spend stays in reports.',
      });
      setConfirmAction(null);
      await refreshAfterMutation(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update account',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRestoreUser(user: DirectoryPerson) {
    setActionBusy(true);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({
        variant: 'success',
        title: `Restored access for ${user.displayName}`,
      });
      await refreshAfterMutation(false);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not restore access',
        description: err instanceof Error ? err.message : 'Try again.',
      });
    } finally {
      setActionBusy(false);
    }
  }

  const exportCsvUrl = useMemo(
    () =>
      buildUsersExportCsvUrl({
        q: queryParams.q,
        buId: queryParams.buId,
        teamId: queryParams.teamId,
        role: queryParams.role,
        userStatus: queryParams.userStatus,
        budgetStatus: queryParams.budgetStatus,
        hasConflict: queryParams.hasConflict,
        sortBy: queryParams.sortBy,
      }),
    [queryParams],
  );

  const moreMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (canManageUsers) {
      items.push({
        id: 'import-csv',
        label: 'Import from CSV',
        hint: 'Add or update people in bulk with a preview',
        onSelect: () => setCsvImportOpen(true),
      });
    }
    items.push({
      id: 'export-csv',
      label: 'Export CSV',
      hint: 'Download people matching your current filters',
      href: exportCsvUrl,
    });
    if (canBulkApplyCaps) {
      items.push({
        id: 'bulk-set-cap',
        label: 'Set cap for many people',
        hint: 'Apply monthly or daily caps across a team or unit',
        onSelect: () => {
          setBulkCapUsers([]);
          setBulkCapOpen(true);
        },
      });
    }
    return items;
  }, [canManageUsers, canBulkApplyCaps, exportCsvUrl]);

  const hasActiveFilters =
    Boolean(urlQ) ||
    Boolean(urlRole) ||
    urlStatus !== 'all' ||
    (!isTeamManager && Boolean(urlScopeId));

  function clearFilters() {
    setSearchInput('');
    setParams(
      {
        q: undefined,
        role: undefined,
        status: undefined,
        scopeType: undefined,
        scopeId: undefined,
      },
      { replace: true },
    );
  }

  function renderPersonStatus(u: DirectoryPerson) {
    const lines: Array<{ text: string; toneClass: string }> = [];

    if (u.userStatus === 'suspended') {
      lines.push({ text: 'Suspended', toneClass: 'text-status-alert' });
    } else if (u.userStatus === 'offboarded') {
      lines.push({ text: 'Left the company', toneClass: 'text-mid' });
    } else {
      const own = describeAbnormalBudgetStatus(u.status, u.policy.alertPct1);
      if (own) lines.push({ text: own.label, toneClass: own.toneClass });
      const parentNote = describeParentCap(u, capUsageByScopeId);
      if (parentNote) lines.push({ text: parentNote.label, toneClass: parentNote.toneClass });
    }

    if (u.identityConflict) {
      lines.push({ text: 'Sign-in sources disagree', toneClass: 'text-status-alert' });
    }

    if (lines.length === 0) return null;

    return (
      <div className="space-y-0.5">
        {lines.map((line, i) => (
          <span
            key={i}
            className={cn('block text-small font-medium whitespace-nowrap', line.toneClass)}
          >
            {line.text}
          </span>
        ))}
      </div>
    );
  }

  function buildPersonMenuItems(
    u: DirectoryPerson,
    opts: {
      canManageThisUser: boolean;
      canEmergencyTopUpUser: boolean;
      canRequestTopUpUser: boolean;
    },
  ): MenuItem[] {
    const items: MenuItem[] = [
      {
        id: 'see-costs',
        label: 'See costs',
        onSelect: () =>
          navigate({ page: 'costs', params: { scopeType: 'user', scopeId: u.userId } }),
      },
    ];

    if (opts.canManageThisUser) {
      items.push({
        id: 'edit-details',
        label: 'Edit details',
        onSelect: () => setEntityDrawer({ kind: 'edit-user', user: u }),
      });
    }

    if (canViewIdentity) {
      items.push({
        id: 'identities',
        label: u.identityConflict ? 'Resolve sign-in conflict' : 'Sign-in identities',
        onSelect: () => openIdentitiesDrawer(u),
      });
    }

    if (opts.canEmergencyTopUpUser || opts.canRequestTopUpUser) {
      items.push({
        id: 'topup',
        label: opts.canEmergencyTopUpUser ? 'Give extra budget' : 'Ask for extra budget',
        onSelect: () =>
          setTopUpTarget({
            mode: opts.canEmergencyTopUpUser ? 'emergency' : 'request',
            scopeType: 'user',
            scopeId: u.userId,
            scopeName: u.displayName,
            targetUserRole: u.role,
            requesterUserId: currentUserId ?? undefined,
            monthlySpendUsd: u.monthlySpendUsd,
            effectiveLimitUsd: u.effectiveLimitUsd,
            monthlyUncapped: u.monthlyUncapped || u.policy.monthlyUncapped,
            activeTopupUsd: u.activeTopupUsd,
            status: u.effectiveStatus ?? u.status,
          }),
      });
    }

    if (opts.canManageThisUser) {
      if (u.userStatus === 'active') {
        items.push({
          id: 'suspend',
          label: 'Suspend access',
          onSelect: () => setConfirmAction({ kind: 'single_suspend', user: u }),
        });
        items.push({
          id: 'offboard',
          label: 'Mark as left company',
          onSelect: () => setConfirmAction({ kind: 'single_offboard', user: u }),
        });
      } else {
        items.push({
          id: 'restore',
          label: 'Restore access',
          onSelect: () => void handleRestoreUser(u),
        });
      }
      items.push({
        id: 'delete',
        label: 'Remove access permanently',
        danger: true,
        onSelect: () => setDeleteTarget({ kind: 'user', user: u }),
      });
    }

    return items;
  }

  const sampleTeamId =
    manageableTeams.find((t) => t.active)?.teamId ?? manageableTeams[0]?.teamId ?? 'team-core';

  return (
    <div className="space-y-6" data-testid="people-page">
      <PageHeader
        title="People"
        lede={
          data
            ? `${data.facets.total.toLocaleString('en-US')} people with accounts · ${data.facets.active.toLocaleString('en-US')} active`
            : 'Directory of people with access, their teams, roles, and monthly caps.'
        }
        actions={
          <>
            <MenuButton
              label="More"
              items={moreMenuItems}
              align="right"
              testId="people-more-menu"
            />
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
                      manageableUnits.find((b) => b.active)?.buId ||
                      manageableUnits[0]?.buId,
                    defaultTeamId:
                      filterTeamId ||
                      manageableTeams.find((t) => t.active)?.teamId ||
                      manageableTeams[0]?.teamId,
                  })
                }
                className="ledger-btn-primary"
              >
                Add person
              </button>
            ) : null}
          </>
        }
      />

      {/* Filter bar (all filters kept in URL) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              type="text"
              id="people-search-input"
              data-testid="people-search-input"
              aria-label="Search people by name, email, or team"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search people…"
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

          {!isTeamManager && !isBuAdmin && businessUnits.length > 0 ? (
            <select
              aria-label="Filter by business unit"
              data-testid="people-unit-filter"
              value={filterBuId}
              onChange={(e) => {
                const nextBu = e.target.value;
                setParams(
                  nextBu
                    ? { scopeType: 'bu', scopeId: nextBu }
                    : { scopeType: undefined, scopeId: undefined },
                  { replace: true },
                );
              }}
              className="h-10 sm:h-9 max-w-[160px] rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              <option value="">All units</option>
              {businessUnits.map((b) => (
                <option key={b.buId} value={b.buId}>
                  {b.name}
                </option>
              ))}
            </select>
          ) : null}

          {!isTeamManager && teamFilterOptions.length > 0 ? (
            <select
              aria-label="Filter by team"
              data-testid="people-team-filter"
              value={filterTeamId}
              onChange={(e) => {
                const nextTeam = e.target.value;
                if (nextTeam) {
                  setParams({ scopeType: 'team', scopeId: nextTeam }, { replace: true });
                } else if (filterBuId && !isBuAdmin) {
                  setParams({ scopeType: 'bu', scopeId: filterBuId }, { replace: true });
                } else {
                  setParams({ scopeType: undefined, scopeId: undefined }, { replace: true });
                }
              }}
              className="h-10 sm:h-9 max-w-[170px] rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              <option value="">All teams</option>
              {teamFilterOptions.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : null}

          <select
            id="people-role-filter"
            data-testid="people-role-filter"
            aria-label="Filter by role"
            value={urlRole}
            onChange={(e) =>
              setParams({ role: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="">All roles</option>
            <option value="org_admin">Organization admin</option>
            <option value="bu_admin">Unit admin</option>
            <option value="team_manager">Team manager</option>
            <option value="finops_viewer">FinOps viewer</option>
            <option value="security_auditor">Security auditor</option>
            <option value="developer">Developer</option>
          </select>

          <select
            id="people-status-filter"
            data-testid="people-status-filter"
            aria-label="Filter by status"
            value={urlStatus === 'all' ? '' : urlStatus}
            onChange={(e) =>
              setParams({ status: e.target.value || undefined }, { replace: true })
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="near_cap">Near cap</option>
            <option value="cheaper_model">Cheaper model</option>
            <option value="stopped">Stopped</option>
            <option value="suspended">Suspended</option>
            <option value="offboarded">Left company</option>
            <option value="conflict">Sign-in conflict</option>
          </select>

          {hasActiveFilters ? (
            <button
              type="button"
              onClick={clearFilters}
              className="ledger-btn-secondary h-10 sm:h-9"
            >
              Clear filters
            </button>
          ) : null}
        </div>

        <select
          aria-label="Sort people"
          data-testid="people-sort-select"
          value={urlSort}
          onChange={(e) =>
            setParams(
              { action: e.target.value === 'spend_desc' ? undefined : e.target.value },
              { replace: true },
            )
          }
          className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          <option value="spend_desc">Highest spend</option>
          <option value="utilization_desc">Highest cap usage</option>
          <option value="requests_desc">Most requests</option>
          <option value="name_asc">Name A–Z</option>
        </select>
      </div>

      {/* Bulk action bar (shown only when >= 1 row selected) */}
      {canSelectPeopleRows && selectedUsersMap.size > 0 ? (
        <div
          data-testid="people-bulk-bar"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-accent-border bg-accent-subtle px-4 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-small font-semibold text-ink">
              {pluralize(selectedUsersMap.size, 'person', 'people')} selected
            </span>

            {canBulkApplyCaps ? (
              <button
                type="button"
                data-testid="bulk-set-cap-btn"
                disabled={actionBusy}
                onClick={() => {
                  setBulkCapUsers(Array.from(selectedUsersMap.values()));
                  setBulkCapOpen(true);
                }}
                className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
              >
                Set cap
              </button>
            ) : null}

            {canManageUsers ? (
              <>
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label="Move selected people to team"
                    data-testid="bulk-move-team-select"
                    value={bulkMoveTeamId}
                    onChange={(e) => setBulkMoveTeamId(e.target.value)}
                    disabled={actionBusy}
                    className="h-9 sm:h-8 max-w-[200px] rounded-lg border border-line bg-card px-2 text-small text-ink focus:border-plot focus:outline-none"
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
                    disabled={!bulkMoveTeamId || actionBusy}
                    onClick={() =>
                      void handleBulkAssign({ targetTeamId: bulkMoveTeamId }, 'Moved people')
                    }
                    className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                  >
                    Move
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <select
                    aria-label="Change role for selected people"
                    data-testid="bulk-set-role-select"
                    value={bulkSetRole}
                    onChange={(e) => setBulkSetRole(e.target.value as UserRole | '')}
                    disabled={actionBusy}
                    className="h-9 sm:h-8 rounded-lg border border-line bg-card px-2 text-small text-ink focus:border-plot focus:outline-none"
                  >
                    <option value="">Change role…</option>
                    <option value="developer">Developer</option>
                    <option value="team_manager">Team manager</option>
                    <option value="finops_viewer">FinOps viewer</option>
                    <option value="security_auditor">Security auditor</option>
                    <option value="bu_admin">Unit admin</option>
                    {isOrgAdmin ? <option value="org_admin">Organization admin</option> : null}
                  </select>
                  <button
                    type="button"
                    data-testid="bulk-set-role-btn"
                    disabled={!bulkSetRole || actionBusy}
                    onClick={() =>
                      bulkSetRole
                        ? void handleBulkAssign(
                            { targetRole: bulkSetRole },
                            `Changed role to ${formatRoleLabel(bulkSetRole)}`,
                          )
                        : undefined
                    }
                    className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                  >
                    Apply role
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="bulk-suspend-btn"
                  disabled={actionBusy}
                  onClick={() =>
                    setConfirmAction({
                      kind: 'bulk_status',
                      status: 'suspended',
                      count: selectedUsersMap.size,
                    })
                  }
                  className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                >
                  Suspend
                </button>
                <button
                  type="button"
                  data-testid="bulk-offboard-btn"
                  disabled={actionBusy}
                  onClick={() =>
                    setConfirmAction({
                      kind: 'bulk_status',
                      status: 'offboarded',
                      count: selectedUsersMap.size,
                    })
                  }
                  className="ledger-btn-danger h-9 sm:h-8 px-2.5 text-small"
                >
                  Mark as left company
                </button>
              </>
            ) : null}
          </div>

          <button
            type="button"
            data-testid="bulk-clear-selection-btn"
            disabled={actionBusy}
            onClick={() => setSelectedUsersMap(new Map())}
            className="text-small font-medium text-plot hover:underline"
          >
            Clear selection
          </button>
        </div>
      ) : null}

      {/* Main directory table */}
      {loading && !data ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-96 w-full" />
        </div>
      ) : error && !data ? (
        <LoadError
          what="People directory"
          detail={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : !data || data.items.length === 0 ? (
        <EmptyNote
          title={hasActiveFilters ? 'No people match these filters' : 'No people with access yet'}
          body={
            hasActiveFilters
              ? 'Try clearing a filter or broadening your search.'
              : 'Add a person or connect your sign-in directory to give your team access.'
          }
          action={
            hasActiveFilters ? (
              <button type="button" onClick={clearFilters} className="ledger-btn-secondary">
                Clear filters
              </button>
            ) : canManageUsers && manageableTeams.length > 0 && primaryOrg ? (
              <button
                type="button"
                onClick={() =>
                  setEntityDrawer({
                    kind: 'user',
                    defaultOrgId: primaryOrg.orgId,
                    defaultBuId: manageableUnits[0]?.buId,
                    defaultTeamId: manageableTeams[0]?.teamId,
                  })
                }
                className="ledger-btn-secondary"
              >
                Add person
              </button>
            ) : undefined
          }
        />
      ) : (
        <>
          {error ? (
            <LoadError
              what="Latest people list"
              detail={error}
              onRetry={() => setReloadTick((n) => n + 1)}
            />
          ) : null}

          <div
            className="rounded-xl border border-line bg-card"
            data-testid="people-directory"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] border-collapse text-left text-body">
                <thead>
                  <tr>
                    {canSelectPeopleRows ? (
                      <th scope="col" className="ledger-th w-9 pr-1 pl-3.5">
                        <input
                          type="checkbox"
                          aria-label="Select all eligible people on this page"
                          data-testid="people-select-all-checkbox"
                          checked={allEligibleSelected}
                          disabled={eligiblePageUsers.length === 0}
                          ref={(el) => {
                            if (el) el.indeterminate = someEligibleSelected;
                          }}
                          onChange={toggleAllEligibleOnPage}
                          className="size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                        />
                      </th>
                    ) : null}
                    <th
                      scope="col"
                      className={cn(
                        'ledger-th min-w-[175px]',
                        canSelectPeopleRows ? 'pl-2' : 'pl-3.5',
                      )}
                    >
                      Person
                    </th>
                    <th scope="col" className="ledger-th min-w-[165px]">
                      Team
                    </th>
                    <th scope="col" className="ledger-th">
                      Role
                    </th>
                    <th scope="col" className="ledger-th w-44">
                      Used this month
                    </th>
                    <th scope="col" className="ledger-th min-w-[115px]">
                      Status
                    </th>
                    <th scope="col" className="ledger-th pr-3.5 text-right">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {data.items.map((u) => {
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
                      can.canEditMemberCaps &&
                      inActorScope &&
                      !isProtectedHigherRole &&
                      (!isSelf || isOrgAdmin);
                    const canManageThisUser =
                      canManageUsers && inActorScope && !isSelf && !isProtectedHigherRole;
                    const canEmergencyTopUpUser =
                      can.canIssueEmergencyTopUp &&
                      inActorScope &&
                      !isProtectedHigherRole &&
                      (!isSelf || isOrgAdmin);
                    const canRequestTopUpUser =
                      !isFinopsViewer && !canEmergencyTopUpUser && isTeamManager && inActorScope;
                    const isSelected = selectedUsersMap.has(u.userId);
                    const isUncapped = Boolean(u.monthlyUncapped || u.policy.monthlyUncapped);

                    return (
                      <tr
                        key={u.userId}
                        data-testid={`people-row-${u.userId}`}
                        className={cn(
                          'transition-colors hover:bg-surface-hover',
                          isSelected && 'bg-accent-subtle/40',
                        )}
                      >
                        {canSelectPeopleRows ? (
                          <td className="w-9 py-2.5 pr-1 pl-3.5">
                            <input
                              type="checkbox"
                              aria-label={`Select ${u.displayName}`}
                              data-testid={`people-select-row-${u.userId}`}
                              checked={isSelected}
                              disabled={!canSelectUserRow(u)}
                              title={
                                isSelf
                                  ? 'You cannot bulk-edit your own account'
                                  : isProtectedHigherRole
                                    ? 'Organization admin accounts require an organization admin'
                                    : !inActorScope
                                      ? 'Outside your unit'
                                      : undefined
                              }
                              onChange={() => toggleRowSelection(u)}
                              className="size-4 rounded border-line accent-plot disabled:cursor-not-allowed disabled:opacity-40"
                            />
                          </td>
                        ) : null}

                        <td className={cn('py-2.5 pr-2.5', canSelectPeopleRows ? 'pl-2' : 'pl-3.5')}>
                          <div className="min-w-0">
                            <p className="font-medium text-ink">{u.displayName}</p>
                            <p
                              title={u.email}
                              className="mt-0.5 max-w-[190px] truncate text-caption text-muted"
                            >
                              {u.email}
                            </p>
                          </div>
                        </td>

                        <td className="px-2.5 py-2.5">
                          <p className="text-body text-ink">{u.teamName}</p>
                          <p className="mt-0.5 text-caption text-muted">{u.buName}</p>
                        </td>

                        <td className="whitespace-nowrap px-2.5 py-2.5 text-body text-mid">
                          {formatRoleLabel(u.role)}
                        </td>

                        <td className="px-2.5 py-2.5">
                          <div className="space-y-1.5">
                            <div className="flex items-baseline justify-between gap-2 whitespace-nowrap font-mono-tabular">
                              <span
                                title={formatUsdSubtitle(u.monthlySpendUsd, 2) ?? undefined}
                                className="font-medium text-ink"
                              >
                                {formatTableMoney(u.monthlySpendUsd)}
                              </span>
                              <span className="text-caption text-muted">
                                {isUncapped
                                  ? 'No cap'
                                  : `of ${formatCapMoney(u.effectiveLimitUsd)}`}
                              </span>
                            </div>
                            {!isUncapped ? (
                              <BudgetBar
                                utilizationPct={u.utilizationPct}
                                status={u.status}
                                alertPct1={u.policy.alertPct1}
                                downgradePct={u.policy.downgradePct}
                                compact
                                ariaLabel={`${u.displayName}: ${Math.round(u.utilizationPct)}% of monthly cap used`}
                              />
                            ) : null}
                          </div>
                        </td>

                        <td className="px-2.5 py-2.5">{renderPersonStatus(u)}</td>

                        <td className="whitespace-nowrap py-2.5 pr-3.5 pl-2 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            {canEditUserCap ? (
                              <button
                                type="button"
                                data-testid={`btn-edit-user-cap-${u.userId}`}
                                onClick={() => {
                                  ensurePolicyMetadata();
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
                                    ancestorAllowedModels: buildAncestorAllowedModels(
                                      primaryOrg,
                                      businessUnits,
                                      allTeams,
                                      'user',
                                      u.buId,
                                      u.teamId,
                                    ),
                                  });
                                }}
                                className="ledger-btn-secondary h-10 sm:h-8 px-2.5 text-small"
                              >
                                Edit cap
                              </button>
                            ) : null}
                            <MenuButton
                              icon
                              label={`Actions for ${u.displayName}`}
                              items={buildPersonMenuItems(u, {
                                canManageThisUser,
                                canEmergencyTopUpUser,
                                canRequestTopUpUser,
                              })}
                              testId={`btn-user-menu-${u.userId}`}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {data.total > pageSize || page > 1 ? (
              <PaginationBar
                page={data.page}
                pageSize={data.pageSize}
                total={data.total}
                totalPages={data.totalPages}
                itemLabel="people"
                onPageChange={setPage}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
              />
            ) : null}
          </div>
        </>
      )}

      {/* Drawers & Dialogs */}
      <PolicyDrawer
        target={policyTarget}
        models={models}
        orgTimezone={orgTimezone}
        operatorEmail={operatorEmail}
        onClose={() => setPolicyTarget(null)}
        onSaved={() => void refreshAfterMutation(true)}
      />

      <CreateEntityDrawer
        state={entityDrawer}
        organizations={drawerOrganizations}
        actorRole={role}
        capabilities={capabilities}
        isOrgAdmin={isOrgAdmin}
        onClose={() => setEntityDrawer(null)}
        onSaved={() => void refreshAfterMutation(false)}
      />

      <ScopeDeleteModal
        target={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={() => {
          setSelectedUsersMap(new Map());
          void refreshAfterMutation(false);
        }}
      />

      <TopUpDrawer
        target={topUpTarget}
        userRole={role}
        currentUserId={currentUserId}
        currentBuId={currentBuId}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void refreshAfterMutation(true)}
      />

      <UserIdentitiesDrawer
        user={identitiesUser}
        sources={idpSources}
        allTeamsFlat={allTeams.map((t) => ({
          teamId: t.teamId,
          name: t.name,
          buId: t.buId,
          buName: t.buName,
          userCount: t.userCount,
        }))}
        canManageIdentity={can.canManageIdentityAndSync}
        onClose={() => setIdentitiesUser(null)}
        onChanged={() => refreshAfterMutation(false)}
      />

      <BulkApplyCapDrawer
        open={bulkCapOpen}
        onClose={() => {
          setBulkCapOpen(false);
          setBulkCapUsers([]);
        }}
        onApplied={() => {
          setSelectedUsersMap(new Map());
          void refreshAfterMutation(true);
        }}
        isTeamManager={isTeamManager}
        userTeamId={userTeamId}
        manageableUnits={manageableUnits}
        manageableTeams={manageableTeams}
        defaultUnitId={filterBuId || undefined}
        defaultTeamId={filterTeamId || undefined}
        selectedUsers={bulkCapUsers}
      />

      <PeopleCsvImportDialog
        open={csvImportOpen}
        sampleTeamId={sampleTeamId}
        onClose={() => setCsvImportOpen(false)}
        onImported={() => void refreshAfterMutation(false)}
      />

      {confirmAction ? (
        <Dialog
          title={
            confirmAction.kind === 'single_suspend'
              ? `Suspend ${confirmAction.user.displayName}?`
              : confirmAction.kind === 'single_offboard'
                ? `Mark ${confirmAction.user.displayName} as left the company?`
                : confirmAction.status === 'suspended'
                  ? `Suspend ${pluralize(confirmAction.count, 'person', 'people')}?`
                  : `Mark ${pluralize(confirmAction.count, 'person', 'people')} as left the company?`
          }
          busy={actionBusy}
          onClose={() => setConfirmAction(null)}
          testId="people-confirm-status-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => setConfirmAction(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="people-confirm-status-btn"
                disabled={actionBusy}
                onClick={() => {
                  if (confirmAction.kind === 'single_suspend') {
                    void handleSingleSuspend(confirmAction.user);
                  } else if (confirmAction.kind === 'single_offboard') {
                    void handleSingleOffboard(confirmAction.user);
                  } else {
                    void handleBulkAssign(
                      { targetStatus: confirmAction.status },
                      confirmAction.status === 'suspended'
                        ? 'Suspended people'
                        : 'Marked people as left the company',
                    );
                  }
                }}
                className="ledger-btn-danger"
              >
                {actionBusy
                  ? 'Saving…'
                  : confirmAction.kind === 'single_suspend' ||
                      (confirmAction.kind === 'bulk_status' &&
                        confirmAction.status === 'suspended')
                    ? 'Suspend access'
                    : 'Mark as left company'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            {confirmAction.kind === 'single_suspend'
              ? `This pauses access for ${confirmAction.user.displayName} (${confirmAction.user.email}) right away. You can restore access any time.`
              : confirmAction.kind === 'single_offboard'
                ? `This stops access for ${confirmAction.user.displayName} (${confirmAction.user.email}) and revokes their active keys right away. Their past spend stays in reports.`
                : confirmAction.status === 'suspended'
                  ? `This pauses access for ${pluralize(confirmAction.count, 'selected person', 'selected people')} right away. You can restore access any time.`
                  : `This stops access for ${pluralize(confirmAction.count, 'selected person', 'selected people')} and revokes their active keys right away. Past spend stays in reports.`}
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
