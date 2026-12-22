import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AccountLinkingPolicy,
  CrossSourceOffboardPolicy,
  DiscoveredIdpGroup,
  IdpConfig,
  IdpGroupMapping,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSourceConfig,
  IdpStatusSummary,
  IdpSyncPlannedAction,
  IdpSyncPlannedActionType,
  IdpSyncResult,
  MultiIdpConflictPolicy,
  OpsCapabilities,
  PaginatedUsersResponse,
  PartnerFederationConfig,
  UserNode,
  UserRole,
  UserStatus,
} from '@agy/shared';
import { ChevronDown, RefreshCw, Search, X } from 'lucide-react';
import {
  createIdpMapping,
  deleteIdpMapping,
  discoverIdentityGroups,
  discoverSourceGroups,
  getPaginatedUsers,
  revokeUser,
  updateIdpConfig,
  updateIdpMapping,
  updateIdpSource,
  updateMultiIdpPolicies,
  updateUser,
  type DiscoverIdentityGroupsResponse,
} from '../../api/client';
import { Link } from '../../router';
import { cn } from '../../utils/cn';
import {
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
  formatSyncModeLabel,
  pluralize,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { PartnerFederationTab } from '../identity/PartnerFederationTab';
import { UserIdentitiesDrawer } from '../identity/UserIdentitiesDrawer';
import { Dialog } from '../ui/Dialog';
import { MenuButton } from '../ui/Menu';
import { EmptyNote, FactList, linkClass } from '../ui/Page';

export type DetailedIdpSyncResult = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

export interface TeamFlatOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount: number;
}

export interface BusinessUnitOption {
  buId: string;
  orgId: string;
  name: string;
  teams: Array<{ teamId: string; name: string; active: boolean; userCount?: number }>;
}

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatPlannedActionTag(action: IdpSyncPlannedActionType): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'blocked' | 'alert';
} {
  switch (action) {
    case 'create':
      return { label: 'Add', tone: 'healthy' };
    case 'reactivate':
      return { label: 'Reactivate', tone: 'healthy' };
    case 'update':
      return { label: 'Update', tone: 'cobalt' };
    case 'offboard':
      return { label: 'Offboard', tone: 'blocked' };
    case 'skip_admin_suspended':
      return { label: 'Kept suspended', tone: 'alert' };
    case 'link_identity':
      return { label: 'Link sign-in', tone: 'cobalt' };
    case 'unlink_secondary_identity':
      return { label: 'Unlink secondary', tone: 'alert' };
    case 'conflict_flagged':
      return { label: 'Needs review', tone: 'alert' };
  }
}

function formatAccountLinkingLabel(policy: AccountLinkingPolicy): string {
  return policy === 'verified_email'
    ? 'Verified email (one shared cap)'
    : 'Separate per sign-in source';
}

function formatConflictPolicyLabel(policy: MultiIdpConflictPolicy): string {
  switch (policy) {
    case 'source_priority':
      return 'Primary source wins';
    case 'highest_privilege':
      return 'Higher role wins';
    case 'manual_review':
      return 'Flag for manual review';
  }
}

function formatCrossSourceOffboardLabel(policy: CrossSourceOffboardPolicy): string {
  return policy === 'primary_authoritative'
    ? 'Offboard when removed from primary source'
    : 'Offboard only when absent from all sources';
}

export interface AccessSignInDisclosuresProps {
  status: IdpStatusSummary;
  sources: IdpSourceConfig[];
  config: IdpConfig | null;
  mappings: IdpGroupMapping[];
  partners: PartnerFederationConfig[];
  primaryOrgId: string | null;
  businessUnits: BusinessUnitOption[];
  allTeamsFlat: TeamFlatOption[];
  canManageIdentity: boolean;
  capabilities: OpsCapabilities;
  syncingSourceId: string | null;
  lastSyncResult: DetailedIdpSyncResult | null;
  dryRunDrawerOpen: boolean;
  onCloseDryRunDrawer: () => void;
  onOpenDryRunDrawer: () => void;
  onRunSync: (dryRun: boolean, sourceId?: string) => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onOpenConnectDrawer: () => void;
}

export function AccessSignInDisclosures({
  status,
  sources,
  config,
  mappings,
  partners,
  primaryOrgId,
  businessUnits,
  allTeamsFlat,
  canManageIdentity,
  capabilities,
  syncingSourceId,
  lastSyncResult,
  dryRunDrawerOpen,
  onCloseDryRunDrawer,
  onOpenDryRunDrawer,
  onRunSync,
  onRefreshAll,
  onOpenConnectDrawer,
}: AccessSignInDisclosuresProps) {
  const { pushToast } = useToast();

  const sourceById = useMemo(
    () => new Map(sources.map((s) => [s.sourceId, s])),
    [sources],
  );
  const primarySource = useMemo(
    () => sources.find((s) => s.isPrimary) ?? sources[0] ?? null,
    [sources],
  );
  const teamLookupById = useMemo(
    () => new Map(allTeamsFlat.map((t) => [t.teamId, t])),
    [allTeamsFlat],
  );

  const activeRoleMode: IdpRoleManagementMode =
    status.roleManagementMode ??
    config?.roleManagementMode ??
    primarySource?.roleManagementMode ??
    'platform_managed';
  const isPlatformManaged = activeRoleMode === 'platform_managed';
  const hasExternalSource =
    sources.some((s) => s.enabled && !isStandaloneProvider(s.provider)) ||
    !isStandaloneProvider(status.activeProvider);

  // Role mode & sync settings
  const [savingRoleMode, setSavingRoleMode] = useState(false);
  const [syncIntervalInput, setSyncIntervalInput] = useState(
    String(
      status.syncIntervalMinutes ??
        status.directorySync.syncIntervalMinutes ??
        config?.syncIntervalMinutes ??
        15,
    ),
  );
  const [autoOffboardInput, setAutoOffboardInput] = useState(
    status.autoOffboardEnabled ??
      status.directorySync.autoOffboardEnabled ??
      config?.autoOffboardEnabled ??
      true,
  );
  const [savingAutoSync, setSavingAutoSync] = useState(false);
  const [confirmRetireLocalOpen, setConfirmRetireLocalOpen] = useState(false);
  const [updatingAuthTransition, setUpdatingAuthTransition] = useState(false);

  useEffect(() => {
    setSyncIntervalInput(
      String(
        status.syncIntervalMinutes ??
          status.directorySync.syncIntervalMinutes ??
          config?.syncIntervalMinutes ??
          15,
      ),
    );
    setAutoOffboardInput(
      status.autoOffboardEnabled ??
        status.directorySync.autoOffboardEnabled ??
        config?.autoOffboardEnabled ??
        true,
    );
  }, [status, config]);

  // Multi-source account rules drawer
  const [policiesDrawerOpen, setPoliciesDrawerOpen] = useState(false);
  const [accountLinkingPolicy, setAccountLinkingPolicy] =
    useState<AccountLinkingPolicy>('verified_email');
  const [multiIdpConflictPolicy, setMultiIdpConflictPolicy] =
    useState<MultiIdpConflictPolicy>('source_priority');
  const [crossSourceOffboardPolicy, setCrossSourceOffboardPolicy] =
    useState<CrossSourceOffboardPolicy>('primary_authoritative');
  const [savingPolicies, setSavingPolicies] = useState(false);
  const [policiesError, setPoliciesError] = useState<string | null>(null);

  // Group mappings & discovery
  const [mappingSourceFilter, setMappingSourceFilter] = useState<string>('all');
  const [discovering, setDiscovering] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<DiscoverIdentityGroupsResponse | null>(null);
  const [mappingDrawerOpen, setMappingDrawerOpen] = useState(false);
  const [editingMapping, setEditingMapping] = useState<IdpGroupMapping | null>(null);
  const [mapSourceId, setMapSourceId] = useState('');
  const [mapProvider, setMapProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [mapGroupId, setMapGroupId] = useState('');
  const [mapGroupName, setMapGroupName] = useState('');
  const [mapBuId, setMapBuId] = useState('');
  const [mapTeamId, setMapTeamId] = useState('');
  const [mapRole, setMapRole] = useState<UserRole>('developer');
  const [mapPriority, setMapPriority] = useState('100');
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [mappingToDelete, setMappingToDelete] = useState<IdpGroupMapping | null>(null);
  const [deletingMapping, setDeletingMapping] = useState(false);

  // Users & sign-in conflicts (loaded lazily only when disclosure opens!)
  const [usersSectionOpen, setUsersSectionOpen] = useState(false);
  const [usersRes, setUsersRes] = useState<PaginatedUsersResponse | null>(null);
  const [usersLoading, setUsersLoading] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [debouncedUserSearch, setDebouncedUserSearch] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState<'all' | UserStatus>('active');
  const [userSourceFilter, setUserSourceFilter] = useState('');
  const [conflictsOnly, setConflictsOnly] = useState(
    status.directorySync.identityConflictCount > 0,
  );
  const [userPage, setUserPage] = useState(1);
  const [inspectingUser, setInspectingUser] = useState<UserNode | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<UserNode | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedUserSearch(userSearch.trim());
      setUserPage(1);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [userSearch]);

  const loadUsers = useCallback(async () => {
    setUsersLoading(true);
    try {
      const res = await getPaginatedUsers({
        q: debouncedUserSearch || undefined,
        userStatus: userStatusFilter === 'all' ? undefined : userStatusFilter,
        sourceId: userSourceFilter || undefined,
        hasConflict: conflictsOnly ? true : undefined,
        page: userPage,
        pageSize: 25,
        sortBy: 'spend_desc',
      });
      setUsersRes(res);
    } catch {
      // Keep prior page on transient error
    } finally {
      setUsersLoading(false);
    }
  }, [debouncedUserSearch, userStatusFilter, userSourceFilter, conflictsOnly, userPage]);

  useEffect(() => {
    if (!usersSectionOpen) return;
    void loadUsers();
  }, [usersSectionOpen, loadUsers]);

  const selectedBu = useMemo(
    () => businessUnits.find((b) => b.buId === mapBuId) ?? businessUnits[0],
    [businessUnits, mapBuId],
  );
  const availableTeams = useMemo(() => selectedBu?.teams ?? [], [selectedBu]);

  useEffect(() => {
    if (!mappingDrawerOpen) return;
    if (!mapBuId && businessUnits[0]) setMapBuId(businessUnits[0].buId);
  }, [mappingDrawerOpen, mapBuId, businessUnits]);

  useEffect(() => {
    if (!mappingDrawerOpen) return;
    if (availableTeams.length > 0 && !availableTeams.some((t) => t.teamId === mapTeamId)) {
      setMapTeamId(availableTeams[0].teamId);
    }
  }, [mappingDrawerOpen, availableTeams, mapTeamId]);

  const filteredMappings = useMemo(() => {
    if (mappingSourceFilter === 'all') return mappings;
    const selectedSrc = sourceById.get(mappingSourceFilter);
    return mappings.filter((m) => {
      if (m.sourceId) return m.sourceId === mappingSourceFilter;
      return Boolean(selectedSrc && selectedSrc.isPrimary && m.idpProvider === selectedSrc.provider);
    });
  }, [mappings, mappingSourceFilter, sourceById]);

  const discoveredGroups: DiscoveredIdpGroup[] = discoverResult?.groups ?? [];

  async function handleChangeRoleMode(nextMode: IdpRoleManagementMode) {
    if (!canManageIdentity || savingRoleMode || nextMode === activeRoleMode) return;
    setSavingRoleMode(true);
    try {
      await updateIdpConfig({ roleManagementMode: nextMode });
      if (primarySource) {
        await updateIdpSource(primarySource.sourceId, { roleManagementMode: nextMode }).catch(
          () => {},
        );
      }
      pushToast({
        variant: 'success',
        title:
          nextMode === 'platform_managed'
            ? 'Roles are now managed in this console'
            : 'Roles are now assigned from sign-in groups',
      });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update role assignment mode',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingRoleMode(false);
    }
  }

  async function handleSaveAutoSync(nextIntervalRaw?: string, nextAutoOffboard?: boolean) {
    if (!canManageIdentity || savingAutoSync) return;
    const intervalVal = Math.max(
      5,
      Math.min(1440, Math.round(Number(nextIntervalRaw ?? syncIntervalInput) || 15)),
    );
    const offboardVal = nextAutoOffboard ?? autoOffboardInput;
    setSavingAutoSync(true);
    try {
      await updateIdpConfig({
        syncIntervalMinutes: intervalVal,
        autoOffboardEnabled: offboardVal,
      });
      if (primarySource) {
        await updateIdpSource(primarySource.sourceId, {
          syncIntervalMinutes: intervalVal,
          autoOffboardEnabled: offboardVal,
        }).catch(() => {});
      }
      setSyncIntervalInput(String(intervalVal));
      setAutoOffboardInput(offboardVal);
      pushToast({
        variant: 'success',
        title: 'Sync and offboarding settings saved',
        description: `Sync every ${intervalVal} minutes · Automatic offboarding ${offboardVal ? 'on' : 'off'}.`,
      });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update sync settings',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSavingAutoSync(false);
    }
  }

  async function handleUpdateBootstrapRetired(retire: boolean) {
    if (!canManageIdentity || updatingAuthTransition) return;
    setUpdatingAuthTransition(true);
    try {
      await updateIdpConfig({ bootstrapAdminRetired: retire });
      setConfirmRetireLocalOpen(false);
      pushToast({
        variant: 'success',
        title: retire ? 'Local password sign-in retired' : 'Local password fallback re-enabled',
      });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update sign-in transition',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setUpdatingAuthTransition(false);
    }
  }

  function openPoliciesDrawer() {
    setPoliciesError(null);
    setAccountLinkingPolicy(status.multiIdpPolicies.accountLinkingPolicy);
    setMultiIdpConflictPolicy(status.multiIdpPolicies.multiIdpConflictPolicy);
    setCrossSourceOffboardPolicy(status.multiIdpPolicies.crossSourceOffboardPolicy);
    setPoliciesDrawerOpen(true);
  }

  async function handleSavePolicies(e: React.FormEvent) {
    e.preventDefault();
    if (!canManageIdentity) return;
    setPoliciesError(null);
    setSavingPolicies(true);
    try {
      await updateMultiIdpPolicies({
        accountLinkingPolicy,
        multiIdpConflictPolicy,
        crossSourceOffboardPolicy,
      });
      setPoliciesDrawerOpen(false);
      pushToast({
        variant: 'success',
        title: 'Multi-source account rules saved',
      });
      await onRefreshAll();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Unable to save rules.');
    } finally {
      setSavingPolicies(false);
    }
  }

  async function handleDiscoverGroups() {
    if (!canManageIdentity) return;
    setDiscovering(true);
    try {
      const res =
        mappingSourceFilter !== 'all'
          ? await discoverSourceGroups(mappingSourceFilter)
          : await discoverIdentityGroups();
      setDiscoverResult(res);
      pushToast({
        variant: res.warning || res.actionRequired ? 'warning' : 'success',
        title:
          res.groups.length > 0
            ? `Found ${pluralize(res.groups.length, 'group')}`
            : `Group discovery finished (${formatSyncModeLabel(res.syncMode)})`,
        description: res.warning ?? 'Select any discovered group to prefill a mapping.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Group discovery failed',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setDiscovering(false);
    }
  }

  function openMappingDrawer(group?: DiscoveredIdpGroup, existing?: IdpGroupMapping) {
    setMappingError(null);
    if (existing) {
      setEditingMapping(existing);
      const matched =
        (existing.sourceId ? sourceById.get(existing.sourceId) : null) ??
        sources.find((s) => s.provider === existing.idpProvider && s.isPrimary) ??
        sources.find((s) => s.provider === existing.idpProvider) ??
        null;
      setMapSourceId(existing.sourceId ?? matched?.sourceId ?? '');
      setMapProvider(existing.idpProvider);
      setMapGroupId(existing.idpGroupId);
      setMapGroupName(existing.idpGroupName);
      setMapBuId(existing.buId);
      setMapTeamId(existing.teamId);
      setMapRole(existing.assignedRole);
      setMapPriority(String(existing.priority));
    } else {
      setEditingMapping(null);
      const preferred =
        (mappingSourceFilter !== 'all' ? sourceById.get(mappingSourceFilter) : null) ??
        (group ? sources.find((s) => s.provider === group.provider) : null) ??
        primarySource;
      setMapSourceId(preferred?.sourceId ?? '');
      setMapProvider(
        group?.provider ?? preferred?.provider ?? config?.activeProvider ?? 'gcp_cloud_identity',
      );
      setMapGroupId(group?.groupId ?? '');
      setMapGroupName(group?.displayName ?? '');
      setMapRole('developer');
      setMapPriority('100');
    }
    setMappingDrawerOpen(true);
  }

  async function handleSaveMapping(e: React.FormEvent) {
    e.preventDefault();
    if (!primaryOrgId || !canManageIdentity) return;
    setMappingError(null);
    setSavingMapping(true);
    try {
      const selectedSrc = mapSourceId ? sourceById.get(mapSourceId) : null;
      const effectiveProvider = selectedSrc?.provider ?? mapProvider;
      const numericPriority = Math.max(1, Math.min(1000, Math.round(Number(mapPriority) || 100)));

      if (editingMapping) {
        await updateIdpMapping(editingMapping.mappingId, {
          sourceId: mapSourceId || null,
          idpGroupName: mapGroupName.trim(),
          buId: mapBuId,
          teamId: mapTeamId,
          assignedRole: mapRole,
          priority: numericPriority,
        });
        pushToast({ variant: 'success', title: `Updated mapping "${mapGroupName.trim()}"` });
      } else {
        await createIdpMapping({
          sourceId: mapSourceId || null,
          idpProvider: effectiveProvider,
          idpGroupId: mapGroupId.trim(),
          idpGroupName: mapGroupName.trim(),
          orgId: primaryOrgId,
          buId: mapBuId,
          teamId: mapTeamId,
          assignedRole: mapRole,
          priority: numericPriority,
        });
        pushToast({ variant: 'success', title: `Added mapping "${mapGroupName.trim()}"` });
      }
      setMappingDrawerOpen(false);
      setEditingMapping(null);
      await onRefreshAll();
    } catch (err) {
      setMappingError(err instanceof Error ? err.message : 'Unable to save group mapping.');
    } finally {
      setSavingMapping(false);
    }
  }

  async function handleConfirmDeleteMapping() {
    if (!mappingToDelete || !canManageIdentity) return;
    const m = mappingToDelete;
    setDeletingMapping(true);
    try {
      await deleteIdpMapping(m.mappingId);
      setMappingToDelete(null);
      pushToast({ variant: 'info', title: `Removed mapping "${m.idpGroupName}"` });
      await onRefreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not delete mapping',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setDeletingMapping(false);
    }
  }

  async function handleConfirmOffboard() {
    if (!confirmOffboardUser) return;
    const user = confirmOffboardUser;
    setBusyUserId(user.userId);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Offboarded from Identity and access',
        offboard: true,
      });
      setConfirmOffboardUser(null);
      pushToast({
        variant: 'warning',
        title: `Offboarded ${user.displayName}`,
        description: `Revoked ${pluralize(res.revokedKeysCount, 'active key')} immediately.`,
      });
      await Promise.all([onRefreshAll(), loadUsers()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not offboard user',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleReactivateUser(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({ variant: 'success', title: `Reactivated ${user.displayName}` });
      await Promise.all([onRefreshAll(), loadUsers()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not reactivate user',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  const conflictCount = status.directorySync.identityConflictCount;
  const offboardedCount = status.offboardedByIdpCount ?? status.directorySync.offboardedUsersCount;
  const circuitBreakerWarning =
    status.directorySync.lastOffboardSkippedReason ?? lastSyncResult?.offboardSkippedReason ?? null;
  const isIdpEnforcedStage = status.bootstrapAdminRetired || status.authMode === 'gcp_identity';
  const isHybridStage = !isIdpEnforcedStage && (status.ssoReady || hasExternalSource);
  const isStandaloneStage = !isIdpEnforcedStage && !isHybridStage;
  const currentInterval =
    status.syncIntervalMinutes ??
    status.directorySync.syncIntervalMinutes ??
    config?.syncIntervalMinutes ??
    15;
  const intervalDirty = Number(syncIntervalInput) !== currentInterval;

  return (
    <div className="divide-y divide-line border-y border-line">
      {/* 1. Group-to-role mappings */}
      <details
        open={!isPlatformManaged}
        data-testid="disclosure-group-mappings"
        className="group py-4"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40">
          <div className="min-w-0">
            <h2 className="text-lead font-semibold text-ink">
              Group-to-role mappings{' '}
              <span className="font-mono-tabular font-normal text-muted">({mappings.length})</span>
            </h2>
            <p className="mt-0.5 text-small text-muted">
              {isPlatformManaged
                ? 'Optional while roles are managed directly in this console.'
                : 'Maps sign-in provider groups to teams and roles in priority order.'}
            </p>
          </div>
          <ChevronDown
            className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>

        <div className="mt-4 space-y-4">
          {/* Role assignment mode switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-paper px-4 py-3">
            <div className="min-w-0">
              <p className="text-body font-medium text-ink">
                {isPlatformManaged
                  ? 'Roles are managed in this console'
                  : 'Roles are assigned from sign-in groups'}
              </p>
              <p className="text-small text-muted">
                {isPlatformManaged
                  ? 'Your provider syncs people and offboarding, while admins set roles on the People page.'
                  : 'Matching group rules update team and role assignments during sign-in and sync.'}
              </p>
            </div>
            {canManageIdentity ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="role-mode-platform-managed"
                  disabled={savingRoleMode || isPlatformManaged}
                  onClick={() => void handleChangeRoleMode('platform_managed')}
                  className={cn(
                    'ledger-btn-secondary h-9 text-small',
                    isPlatformManaged && 'border-plot bg-accent-subtle text-plot',
                  )}
                >
                  Manage roles here
                </button>
                <button
                  type="button"
                  data-testid="role-mode-idp-group-mapped"
                  disabled={savingRoleMode || !isPlatformManaged}
                  onClick={() => void handleChangeRoleMode('idp_group_mapped')}
                  className={cn(
                    'ledger-btn-secondary h-9 text-small',
                    !isPlatformManaged && 'border-plot bg-accent-subtle text-plot',
                  )}
                >
                  Map from groups
                </button>
              </div>
            ) : null}
          </div>

          {/* Actions toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {sources.length > 1 ? (
              <select
                aria-label="Filter mappings by sign-in source"
                data-testid="mappings-source-filter"
                value={mappingSourceFilter}
                onChange={(e) => setMappingSourceFilter(e.target.value)}
                className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
              >
                <option value="all">All sign-in sources</option>
                {sources.map((s) => (
                  <option key={s.sourceId} value={s.sourceId}>
                    {s.name}
                  </option>
                ))}
              </select>
            ) : (
              <span />
            )}

            {canManageIdentity ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="btn-discover-idp-groups"
                  disabled={discovering}
                  onClick={() => void handleDiscoverGroups()}
                  className="ledger-btn-secondary h-10 sm:h-9"
                >
                  {discovering ? 'Discovering…' : 'Discover groups'}
                </button>
                <button
                  type="button"
                  data-testid="btn-dryrun-idp-sync"
                  disabled={Boolean(syncingSourceId)}
                  onClick={() =>
                    void onRunSync(
                      true,
                      mappingSourceFilter !== 'all' ? mappingSourceFilter : undefined,
                    )
                  }
                  className="ledger-btn-secondary h-10 sm:h-9"
                >
                  Preview sync
                </button>
                <button
                  type="button"
                  data-testid="btn-add-mapping"
                  onClick={() => openMappingDrawer()}
                  className="ledger-btn-secondary h-10 sm:h-9"
                >
                  Add mapping
                </button>
              </div>
            ) : null}
          </div>

          {/* Discovered groups banner */}
          {discoverResult ? (
            <div
              data-testid="idp-discover-banner"
              className="space-y-2 rounded-lg border border-line bg-paper px-4 py-3 text-small"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">
                  Found {pluralize(discoverResult.groups.length, 'group')} (
                  {formatSyncModeLabel(discoverResult.syncMode)})
                </span>
                {discoverResult.controlPlaneServiceAccountEmail ? (
                  <span className="font-code text-caption text-muted">
                    {discoverResult.controlPlaneServiceAccountEmail}
                  </span>
                ) : null}
              </div>
              {discoverResult.warning ? (
                <p className="text-mid">{discoverResult.warning}</p>
              ) : null}
              {discoverResult.actionRequired ? (
                <p className="text-status-alert">{discoverResult.actionRequired}</p>
              ) : null}
              {discoverResult.groups.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {discoverResult.groups.map((g) => (
                    <button
                      key={`${g.provider}-${g.groupId}`}
                      type="button"
                      onClick={() => openMappingDrawer(g)}
                      className="rounded-md border border-line bg-card px-2.5 py-1 text-caption font-medium text-ink hover:border-plot hover:text-plot"
                    >
                      + {g.displayName}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {lastSyncResult?.dryRun ? (
            <div
              data-testid="idp-sync-banner"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-paper px-4 py-3 text-small"
            >
              <p className="text-mid">
                Sync preview ({formatDateTime(lastSyncResult.syncedAt)}):{' '}
                <span className="font-mono-tabular text-ink">
                  {lastSyncResult.plannedCreates ?? 0} to add · {lastSyncResult.plannedUpdates ?? 0}{' '}
                  to update · {lastSyncResult.plannedOffboards ?? 0} to offboard
                </span>
              </p>
              <button
                type="button"
                data-testid="btn-open-dryrun-diff"
                onClick={onOpenDryRunDrawer}
                className="ledger-btn-secondary h-8 px-2.5 text-caption"
              >
                Review changes ({lastSyncResult.plannedActions?.length ?? 0})
              </button>
            </div>
          ) : null}

          {/* Mappings table */}
          {filteredMappings.length === 0 ? (
            <EmptyNote
              title="No group mappings yet"
              body="Discover groups from your provider or add a rule to map a security group to a team and role."
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[740px] border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">Provider</th>
                      <th scope="col" className="ledger-th">Group</th>
                      <th scope="col" className="ledger-th">Team</th>
                      <th scope="col" className="ledger-th">Role</th>
                      <th scope="col" className="ledger-th text-right">Priority</th>
                      {canManageIdentity ? (
                        <th scope="col" className="ledger-th text-right">Action</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filteredMappings.map((m) => (
                      <tr
                        key={m.mappingId}
                        data-testid={`mapping-row-${m.mappingId}`}
                        className="hover:bg-surface-hover"
                      >
                        <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                          {formatIdpProviderLabel(m.idpProvider)}
                        </td>
                        <td className="max-w-[220px] px-3.5 py-3">
                          <p className="font-medium text-ink">{m.idpGroupName}</p>
                          <p
                            className="truncate font-code text-caption text-muted"
                            title={m.idpGroupId}
                          >
                            {m.idpGroupId}
                          </p>
                        </td>
                        <td className="px-3.5 py-3 text-small text-mid">
                          {m.buName ?? m.buId} / {m.teamName ?? m.teamId}
                        </td>
                        <td className="px-3.5 py-3 text-small text-ink whitespace-nowrap">
                          {formatRoleLabel(m.assignedRole)}
                        </td>
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-small text-mid whitespace-nowrap">
                          {m.priority}
                        </td>
                        {canManageIdentity ? (
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            <MenuButton
                              label={`Actions for ${m.idpGroupName}`}
                              icon
                              items={[
                                {
                                  id: 'edit',
                                  label: 'Edit mapping',
                                  onSelect: () => openMappingDrawer(undefined, m),
                                },
                                {
                                  id: 'delete',
                                  label: 'Delete mapping',
                                  danger: true,
                                  onSelect: () => setMappingToDelete(m),
                                },
                              ]}
                            />
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </details>

      {/* 2. Multi-source account rules, sync & offboarding settings */}
      <details data-testid="disclosure-sync-settings" className="group py-4">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40">
          <div className="min-w-0">
            <h2 className="text-lead font-semibold text-ink">
              Sync, offboarding, and multi-source rules
            </h2>
            <p className="mt-0.5 text-small text-muted">
              Schedule directory sync, automatic key revocation on departure, and rules when
              someone exists in more than one provider.
            </p>
          </div>
          <ChevronDown
            className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>

        <div className="mt-4 space-y-6">
          {/* Sync & offboarding controls */}
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <div className="space-y-3">
              <h3 className="text-body font-semibold text-ink">Directory sync and offboarding</h3>
              <FactList
                items={[
                  {
                    label: 'Last sync',
                    value: formatRelativeTime(status.directorySync.lastSyncAt),
                  },
                  {
                    label: 'Next scheduled sync',
                    value: status.nextScheduledSyncAt
                      ? formatRelativeTime(status.nextScheduledSyncAt)
                      : hasExternalSource
                        ? `Every ${currentInterval}m`
                        : 'Manual',
                  },
                  {
                    label: 'Offboarded by directory sync',
                    value: pluralize(offboardedCount, 'person', 'people'),
                  },
                ]}
              />

              {canManageIdentity ? (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-wrap items-end gap-2">
                    <div>
                      <label htmlFor="identity-sync-interval-input" className="ledger-label">
                        Sync interval (minutes)
                      </label>
                      <input
                        id="identity-sync-interval-input"
                        data-testid="identity-sync-interval-input"
                        type="number"
                        min={5}
                        max={1440}
                        value={syncIntervalInput}
                        onChange={(e) => setSyncIntervalInput(e.target.value)}
                        className="ledger-input w-28 font-mono-tabular"
                      />
                    </div>
                    {intervalDirty ? (
                      <button
                        type="button"
                        data-testid="btn-save-sync-interval"
                        disabled={savingAutoSync}
                        onClick={() => void handleSaveAutoSync()}
                        className="ledger-btn-secondary h-9"
                      >
                        {savingAutoSync ? 'Saving…' : 'Save interval'}
                      </button>
                    ) : null}
                  </div>

                  <label className="flex items-center gap-2.5 text-body text-ink">
                    <input
                      type="checkbox"
                      id="toggle-auto-offboard"
                      data-testid="toggle-auto-offboard"
                      checked={autoOffboardInput}
                      disabled={savingAutoSync}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setAutoOffboardInput(next);
                        void handleSaveAutoSync(syncIntervalInput, next);
                      }}
                      className="size-4 accent-plot"
                    />
                    Automatically offboard people and revoke keys when removed in the provider
                  </label>
                </div>
              ) : null}

              {circuitBreakerWarning ? (
                <p
                  role="alert"
                  data-testid="identity-circuit-breaker-warning"
                  className="rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-2.5 text-small text-ink"
                >
                  <strong className="font-semibold text-status-alert">
                    Automatic offboarding paused:
                  </strong>{' '}
                  {circuitBreakerWarning}
                </p>
              ) : null}
            </div>

            {/* Multi-source account rules & auth transition */}
            <div className="space-y-5">
              <div className="space-y-3" data-testid="idp-multi-governance-strip">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-body font-semibold text-ink">Multi-source account rules</h3>
                  {canManageIdentity ? (
                    <button
                      type="button"
                      data-testid="btn-edit-multi-idp-rules"
                      onClick={openPoliciesDrawer}
                      className="ledger-btn-secondary h-8 px-2.5 text-small"
                    >
                      Edit rules
                    </button>
                  ) : null}
                </div>
                <FactList
                  items={[
                    {
                      label: 'Account linking',
                      value: formatAccountLinkingLabel(
                        status.multiIdpPolicies.accountLinkingPolicy,
                      ),
                    },
                    {
                      label: 'Conflict precedence',
                      value: formatConflictPolicyLabel(
                        status.multiIdpPolicies.multiIdpConflictPolicy,
                      ),
                    },
                    {
                      label: 'Cross-source offboarding',
                      value: formatCrossSourceOffboardLabel(
                        status.multiIdpPolicies.crossSourceOffboardPolicy,
                      ),
                    },
                  ]}
                />
              </div>

              <div className="space-y-2 border-t border-line pt-4">
                <h3 className="text-body font-semibold text-ink">Local password transition</h3>
                <p className="text-small text-mid">
                  {isIdpEnforcedStage
                    ? 'Single sign-in is enforced. Local email and password sign-in is turned off.'
                    : isHybridStage
                      ? status.adminSsoVerified
                        ? `Both single sign-in and local passwords are active. Single sign-in has been verified by ${status.lastVerifiedAdminSsoEmail ?? 'an organization admin'}.`
                        : 'Both single sign-in and local passwords are active. Sign in once with your provider as an organization admin to allow retiring local passwords.'
                      : 'Local accounts are active. Connect an identity provider anytime without redeploying.'}
                </p>
                {canManageIdentity ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {isStandaloneStage ? (
                      <button
                        type="button"
                        data-testid="btn-transition-connect-idp"
                        onClick={onOpenConnectDrawer}
                        className="ledger-btn-secondary h-9"
                      >
                        Add external provider
                      </button>
                    ) : null}
                    {isHybridStage ? (
                      <button
                        type="button"
                        data-testid="btn-retire-local-password"
                        disabled={!status.adminSsoVerified || updatingAuthTransition}
                        onClick={() => setConfirmRetireLocalOpen(true)}
                        className="ledger-btn-secondary h-9"
                      >
                        Retire local passwords
                      </button>
                    ) : null}
                    {isIdpEnforcedStage && status.authMode !== 'gcp_identity' ? (
                      <button
                        type="button"
                        data-testid="btn-reenable-hybrid"
                        disabled={updatingAuthTransition}
                        onClick={() => void handleUpdateBootstrapRetired(false)}
                        className="ledger-btn-secondary h-9"
                      >
                        {updatingAuthTransition ? 'Updating…' : 'Re-enable local fallback'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </details>

      {/* 3. Users with sign-in conflicts */}
      <details
        open={usersSectionOpen}
        onToggle={(e) => setUsersSectionOpen((e.currentTarget as HTMLDetailsElement).open)}
        data-testid="disclosure-signin-conflicts"
        className="group py-4"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lead font-semibold text-ink">Users and sign-in conflicts</h2>
              {conflictCount > 0 ? (
                <StatusTag label={pluralize(conflictCount, 'conflict')} tone="alert" />
              ) : null}
            </div>
            <p className="mt-0.5 text-small text-muted">
              Inspect linked external sign-ins, resolve multi-source conflicts, or offboard a person
              immediately.
            </p>
          </div>
          <ChevronDown
            className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>

        <div className="mt-4 space-y-4" data-testid="identity-panel-users">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-full sm:w-56">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  aria-label="Search people by name or email"
                  data-testid="identity-users-search"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder="Search name or email…"
                  className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
                />
                {userSearch ? (
                  <button
                    type="button"
                    aria-label="Clear people search"
                    onClick={() => setUserSearch('')}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <select
                aria-label="Filter people by account status"
                value={userStatusFilter}
                onChange={(e) => {
                  setUserStatusFilter(e.target.value as 'all' | UserStatus);
                  setUserPage(1);
                }}
                className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
              >
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
                <option value="offboarded">Offboarded</option>
                <option value="all">All statuses</option>
              </select>

              {sources.length > 1 ? (
                <select
                  aria-label="Filter people by sign-in source"
                  data-testid="identity-users-source-filter"
                  value={userSourceFilter}
                  onChange={(e) => {
                    setUserSourceFilter(e.target.value);
                    setUserPage(1);
                  }}
                  className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
                >
                  <option value="">All sign-in sources</option>
                  {sources.map((s) => (
                    <option key={s.sourceId} value={s.sourceId}>
                      {s.name}
                    </option>
                  ))}
                </select>
              ) : null}

              <label className="inline-flex h-10 sm:h-9 cursor-pointer items-center gap-2 rounded-lg border border-line bg-card px-3 text-small text-ink">
                <input
                  type="checkbox"
                  data-testid="identity-users-conflicts-toggle"
                  checked={conflictsOnly}
                  onChange={(e) => {
                    setConflictsOnly(e.target.checked);
                    setUserPage(1);
                  }}
                  className="size-4 accent-plot"
                />
                Conflicts only
              </label>
            </div>

            <Link
              to={{ page: 'people', params: conflictCount > 0 ? { status: 'conflict' } : undefined }}
              className={`${linkClass} text-small`}
            >
              Open in People
            </Link>
          </div>

          {usersLoading && !usersRes ? (
            <p className="py-6 text-small text-muted">Loading people…</p>
          ) : usersRes && usersRes.items.length === 0 ? (
            <EmptyNote
              title={conflictsOnly ? 'No sign-in conflicts' : 'No people match these filters'}
              body={
                conflictsOnly
                  ? 'Every linked account has a single clear sign-in source.'
                  : 'Try clearing search or changing the status filter.'
              }
            />
          ) : usersRes ? (
            <div className="overflow-hidden rounded-xl border border-line bg-card">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-left text-body">
                  <thead>
                    <tr>
                      <th scope="col" className="ledger-th">Person</th>
                      <th scope="col" className="ledger-th">Team and role</th>
                      <th scope="col" className="ledger-th">Sign-in sources</th>
                      <th scope="col" className="ledger-th">Status</th>
                      <th scope="col" className="ledger-th text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {usersRes.items.map((user) => {
                      const linkedCount =
                        user.linkedIdentitiesCount ?? (user.linkedProviders?.length || 1);
                      return (
                        <tr
                          key={user.userId}
                          data-testid={`identity-user-${user.userId}`}
                          className="hover:bg-surface-hover"
                        >
                          <td className="max-w-[220px] px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-ink">{user.displayName}</span>
                              {user.identityConflict ? (
                                <StatusTag label="Conflict" tone="alert" />
                              ) : null}
                            </div>
                            <p className="truncate text-small text-muted" title={user.email}>
                              {user.email}
                            </p>
                          </td>
                          <td className="px-3.5 py-3 text-small">
                            <p className="text-ink">
                              {user.buName} / {user.teamName}
                            </p>
                            <p className="text-muted">{formatRoleLabel(user.role)}</p>
                          </td>
                          <td className="px-3.5 py-3 text-small text-mid">
                            {formatIdpProviderLabel(user.idpProvider)}
                            {linkedCount > 1 ? ` (${linkedCount} linked)` : ''}
                          </td>
                          <td className="px-3.5 py-3 whitespace-nowrap">
                            {user.userStatus !== 'active' ? (
                              <UserStatusTag status={user.userStatus} />
                            ) : (
                              <span className="text-small text-muted">Active</span>
                            )}
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`btn-user-identities-${user.userId}`}
                                onClick={() => setInspectingUser(user)}
                                className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                              >
                                {user.identityConflict ? 'Resolve' : 'Linked sign-ins'}
                              </button>
                              {canManageIdentity ? (
                                <MenuButton
                                  label={`Account actions for ${user.displayName}`}
                                  icon
                                  items={
                                    user.userStatus === 'active'
                                      ? [
                                          {
                                            id: 'offboard',
                                            label: 'Offboard and revoke keys',
                                            danger: true,
                                            disabled: busyUserId === user.userId,
                                            onSelect: () => setConfirmOffboardUser(user),
                                          },
                                        ]
                                      : [
                                          {
                                            id: 'reactivate',
                                            label: 'Reactivate account',
                                            disabled: busyUserId === user.userId,
                                            onSelect: () => void handleReactivateUser(user),
                                          },
                                        ]
                                  }
                                />
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {usersRes.total > usersRes.pageSize || userPage > 1 ? (
                <PaginationBar
                  page={usersRes.page}
                  pageSize={usersRes.pageSize}
                  total={usersRes.total}
                  totalPages={usersRes.totalPages}
                  itemLabel="people"
                  onPageChange={setUserPage}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </details>

      {/* 4. Partner federation (ThaID / external citizen portals) */}
      <details data-testid="disclosure-partner-federation" className="group py-4">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40">
          <div className="min-w-0">
            <h2 className="text-lead font-semibold text-ink">
              Partner federation{' '}
              <span className="font-mono-tabular font-normal text-muted">({partners.length})</span>
            </h2>
            <p className="mt-0.5 text-small text-muted">
              Trusted external portals such as ThaID for seamless citizen handoff.
            </p>
          </div>
          <ChevronDown
            className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="mt-4">
          <PartnerFederationTab
            partners={partners}
            allTeamsFlat={allTeamsFlat}
            defaultTeamId={config?.defaultTeamId ?? null}
            canManagePartners={canManageIdentity}
            capabilities={capabilities}
            onRefresh={onRefreshAll}
          />
        </div>
      </details>

      {/* User linked identities & conflict resolution drawer */}
      <UserIdentitiesDrawer
        user={inspectingUser}
        sources={sources}
        allTeamsFlat={allTeamsFlat}
        canManageIdentity={canManageIdentity}
        onClose={() => setInspectingUser(null)}
        onChanged={async () => {
          await Promise.all([onRefreshAll(), loadUsers()]);
        }}
      />

      {/* Multi-source account rules drawer */}
      <SlideOverDrawer
        open={policiesDrawerOpen}
        onClose={() => !savingPolicies && setPoliciesDrawerOpen(false)}
        title="Multi-source account rules"
        subtitle="Decide how accounts found in more than one provider are linked, reconciled, and offboarded."
        testId="multi-idp-policies-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPoliciesDrawerOpen(false)}
              className="ledger-btn-secondary"
              disabled={savingPolicies}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="multi-idp-policies-form"
              data-testid="btn-save-multi-idp-policies"
              className="ledger-btn-primary"
              disabled={savingPolicies}
            >
              {savingPolicies ? 'Saving…' : 'Save rules'}
            </button>
          </>
        }
      >
        <form id="multi-idp-policies-form" onSubmit={handleSavePolicies} className="space-y-5">
          {policiesError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {policiesError}
            </div>
          ) : null}

          <div>
            <label htmlFor="policy-account-linking" className="ledger-label">
              Account linking
            </label>
            <select
              id="policy-account-linking"
              data-testid="policy-account-linking"
              value={accountLinkingPolicy}
              onChange={(e) => setAccountLinkingPolicy(e.target.value as AccountLinkingPolicy)}
              className="ledger-input"
            >
              <option value="verified_email">
                Verified email — share one account and one budget cap (recommended)
              </option>
              <option value="strict_per_source">
                Separate per source — do not link automatically by email
              </option>
            </select>
          </div>

          <div>
            <label htmlFor="policy-conflict-precedence" className="ledger-label">
              When two sources disagree on team or role
            </label>
            <select
              id="policy-conflict-precedence"
              data-testid="policy-conflict-precedence"
              value={multiIdpConflictPolicy}
              onChange={(e) => setMultiIdpConflictPolicy(e.target.value as MultiIdpConflictPolicy)}
              className="ledger-input"
            >
              <option value="source_priority">Primary or higher-priority source wins</option>
              <option value="highest_privilege">Keep the higher role</option>
              <option value="manual_review">Flag for manual admin review</option>
            </select>
          </div>

          <div>
            <label htmlFor="policy-cross-offboard" className="ledger-label">
              Offboarding across sources
            </label>
            <select
              id="policy-cross-offboard"
              data-testid="policy-cross-offboard"
              value={crossSourceOffboardPolicy}
              onChange={(e) =>
                setCrossSourceOffboardPolicy(e.target.value as CrossSourceOffboardPolicy)
              }
              className="ledger-input"
            >
              <option value="primary_authoritative">
                Offboard when removed from primary source; unlink secondary only
              </option>
              <option value="all_sources_absent">
                Offboard only when absent from every enabled source
              </option>
            </select>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Add / Edit group mapping drawer */}
      <SlideOverDrawer
        open={mappingDrawerOpen}
        onClose={() => {
          if (!savingMapping) {
            setMappingDrawerOpen(false);
            setEditingMapping(null);
          }
        }}
        title={editingMapping ? `Edit ${editingMapping.idpGroupName}` : 'Add group mapping'}
        subtitle="Map a provider security group to a business unit, team, and role."
        testId="add-mapping-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setMappingDrawerOpen(false);
                setEditingMapping(null);
              }}
              className="ledger-btn-secondary"
              disabled={savingMapping}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-mapping-form"
              data-testid="mapping-submit-btn"
              className="ledger-btn-primary"
              disabled={savingMapping}
            >
              {savingMapping ? 'Saving…' : editingMapping ? 'Save changes' : 'Add mapping'}
            </button>
          </>
        }
      >
        <form id="add-mapping-form" onSubmit={handleSaveMapping} className="space-y-4">
          {mappingError ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {mappingError}
            </div>
          ) : null}

          <datalist id="identity-discovered-groups-list">
            {discoveredGroups.map((g) => (
              <option key={g.groupId} value={g.groupId}>
                {g.displayName}
              </option>
            ))}
          </datalist>

          {sources.length > 0 ? (
            <div>
              <label htmlFor="map-source" className="ledger-label">
                Sign-in source
              </label>
              <select
                id="map-source"
                data-testid="map-source"
                value={mapSourceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setMapSourceId(nextId);
                  const matched = sourceById.get(nextId);
                  if (matched && !editingMapping) setMapProvider(matched.provider);
                }}
                className="ledger-input"
              >
                <option value="">Any source for this provider</option>
                {sources
                  .filter((s) => !editingMapping || s.provider === editingMapping.idpProvider)
                  .map((s) => (
                    <option key={s.sourceId} value={s.sourceId}>
                      {s.name} ({formatIdpProviderLabel(s.provider)})
                    </option>
                  ))}
              </select>
            </div>
          ) : null}

          <div>
            <label htmlFor="map-provider" className="ledger-label">
              Provider
            </label>
            <select
              id="map-provider"
              disabled={Boolean(editingMapping) || Boolean(mapSourceId)}
              value={isStandaloneProvider(mapProvider) ? 'standalone_local' : mapProvider}
              onChange={(e) => setMapProvider(e.target.value as IdpProvider)}
              className="ledger-input"
            >
              <option value="gcp_cloud_identity">Google Cloud Identity</option>
              <option value="entra_id">Microsoft Entra ID</option>
              <option value="generic_oidc">Company sign-in (OIDC)</option>
              <option value="standalone_local">Local accounts</option>
            </select>
          </div>

          <div>
            <label htmlFor="map-group-id" className="ledger-label">
              Group ID or email
            </label>
            <input
              id="map-group-id"
              data-testid="map-group-id"
              type="text"
              list="identity-discovered-groups-list"
              required
              disabled={Boolean(editingMapping)}
              placeholder="e.g. ai-sre@company.example.com"
              value={mapGroupId}
              onChange={(e) => {
                const val = e.target.value;
                setMapGroupId(val);
                if (!mapGroupName.trim()) {
                  const found = discoveredGroups.find(
                    (g) => g.groupId.toLowerCase() === val.trim().toLowerCase(),
                  );
                  if (found) setMapGroupName(found.displayName);
                }
              }}
              className="ledger-input font-code"
            />
          </div>

          <div>
            <label htmlFor="map-group-name" className="ledger-label">
              Group display name
            </label>
            <input
              id="map-group-name"
              data-testid="map-group-name"
              type="text"
              required
              placeholder="e.g. Platform SRE"
              value={mapGroupName}
              onChange={(e) => setMapGroupName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="map-bu" className="ledger-label">
                Business unit
              </label>
              <select
                id="map-bu"
                value={mapBuId}
                onChange={(e) => setMapBuId(e.target.value)}
                required
                className="ledger-input"
              >
                {businessUnits.map((b) => (
                  <option key={b.buId} value={b.buId}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="map-team" className="ledger-label">
                Team
              </label>
              <select
                id="map-team"
                value={mapTeamId}
                onChange={(e) => setMapTeamId(e.target.value)}
                required
                className="ledger-input"
              >
                {availableTeams.map((t) => (
                  <option key={t.teamId} value={t.teamId}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="map-role" className="ledger-label">
                Role
              </label>
              <select
                id="map-role"
                value={mapRole}
                onChange={(e) => setMapRole(e.target.value as UserRole)}
                className="ledger-input"
              >
                <option value="developer">Developer</option>
                <option value="team_manager">Team manager</option>
                <option value="bu_admin">Unit admin</option>
                <option value="finops_viewer">FinOps viewer</option>
                <option value="org_admin">Organization admin</option>
              </select>
            </div>
            <div>
              <label htmlFor="map-priority" className="ledger-label">
                Priority (lower wins)
              </label>
              <input
                id="map-priority"
                type="number"
                min={1}
                max={1000}
                value={mapPriority}
                onChange={(e) => setMapPriority(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Dry-run sync preview drawer */}
      <SlideOverDrawer
        open={dryRunDrawerOpen && Boolean(lastSyncResult?.dryRun)}
        onClose={onCloseDryRunDrawer}
        title="Sync preview"
        subtitle={
          lastSyncResult
            ? `${lastSyncResult.sourceName ?? formatIdpProviderLabel(lastSyncResult.provider)} · No changes have been applied yet`
            : undefined
        }
        testId="dryrun-sync-drawer"
        widthClass="max-w-2xl"
        footer={
          <>
            <button type="button" onClick={onCloseDryRunDrawer} className="ledger-btn-secondary">
              Close
            </button>
            {canManageIdentity ? (
              <button
                type="button"
                data-testid="btn-apply-sync-from-dryrun"
                disabled={Boolean(syncingSourceId)}
                onClick={() => {
                  const targetSrc = lastSyncResult?.sourceId ?? undefined;
                  onCloseDryRunDrawer();
                  void onRunSync(false, targetSrc);
                }}
                className="ledger-btn-primary"
              >
                <RefreshCw
                  className={cn('size-3.5', syncingSourceId && 'animate-spin')}
                  aria-hidden="true"
                />
                {syncingSourceId ? 'Syncing…' : 'Apply sync'}
              </button>
            ) : null}
          </>
        }
      >
        {lastSyncResult ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4 border-y border-line py-3.5 sm:grid-cols-4">
              <div>
                <p className="text-small text-muted">Add</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-positive">
                  {lastSyncResult.plannedCreates ?? 0}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Update</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-plot">
                  {lastSyncResult.plannedUpdates ?? 0}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Offboard</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-status-blocked">
                  {lastSyncResult.plannedOffboards ?? 0}
                </p>
              </div>
              <div>
                <p className="text-small text-muted">Conflicts</p>
                <p className="mt-0.5 font-mono-tabular text-title font-semibold text-status-alert">
                  {lastSyncResult.conflictsFlagged ?? 0}
                </p>
              </div>
            </div>

            {lastSyncResult.offboardSkippedReason ? (
              <p className="rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-2.5 text-small text-ink">
                <strong className="font-semibold text-status-alert">Offboarding guard:</strong>{' '}
                {lastSyncResult.offboardSkippedReason}
              </p>
            ) : null}

            {(lastSyncResult.plannedActions?.length ?? 0) === 0 ? (
              <EmptyNote
                title="Directory is already up to date"
                body="No account additions, updates, or offboardings are needed."
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-line bg-card">
                <div className="overflow-x-auto">
                  <table
                    data-testid="dryrun-planned-actions-table"
                    className="w-full min-w-[560px] border-collapse text-left text-small"
                  >
                    <thead>
                      <tr>
                        <th scope="col" className="ledger-th">Person</th>
                        <th scope="col" className="ledger-th">Change</th>
                        <th scope="col" className="ledger-th">Team</th>
                        <th scope="col" className="ledger-th">Role</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {(lastSyncResult.plannedActions ?? []).map((act, idx) => {
                        const badge = formatPlannedActionTag(act.action);
                        const fromTeam = act.fromTeam
                          ? (teamLookupById.get(act.fromTeam)?.name ?? act.fromTeam)
                          : '—';
                        const toTeam = act.toTeam
                          ? (teamLookupById.get(act.toTeam)?.name ?? act.toTeam)
                          : '—';
                        const fromRole = act.fromRole ? formatRoleLabel(act.fromRole) : '—';
                        const toRole = act.toRole ? formatRoleLabel(act.toRole) : '—';
                        return (
                          <tr key={`${act.email}-${act.action}-${idx}`}>
                            <td className="px-3 py-2.5 font-mono-tabular text-ink">{act.email}</td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <StatusTag label={badge.label} tone={badge.tone} />
                            </td>
                            <td className="px-3 py-2.5 text-mid">
                              {fromTeam === toTeam ? toTeam : `${fromTeam} → ${toTeam}`}
                            </td>
                            <td className="px-3 py-2.5 text-mid whitespace-nowrap">
                              {fromRole === toRole ? toRole : `${fromRole} → ${toRole}`}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Delete mapping dialog */}
      {mappingToDelete ? (
        <Dialog
          title={`Delete "${mappingToDelete.idpGroupName}"?`}
          busy={deletingMapping}
          onClose={() => setMappingToDelete(null)}
          testId="delete-mapping-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={deletingMapping}
                onClick={() => setMappingToDelete(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-delete-mapping-${mappingToDelete.mappingId}`}
                disabled={deletingMapping}
                onClick={() => void handleConfirmDeleteMapping()}
                className="ledger-btn-danger"
              >
                {deletingMapping ? 'Deleting…' : 'Delete mapping'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            People in{' '}
            <strong className="font-semibold text-ink">{mappingToDelete.idpGroupName}</strong> will
            no longer be assigned automatically by this rule on future sign-ins or syncs.
          </p>
        </Dialog>
      ) : null}

      {/* Retire local passwords dialog */}
      {confirmRetireLocalOpen ? (
        <Dialog
          title="Retire local password sign-in?"
          busy={updatingAuthTransition}
          onClose={() => setConfirmRetireLocalOpen(false)}
          testId="retire-local-password-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={updatingAuthTransition}
                onClick={() => setConfirmRetireLocalOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-retire-local-password"
                disabled={updatingAuthTransition}
                onClick={() => void handleUpdateBootstrapRetired(true)}
                className="ledger-btn-primary"
              >
                {updatingAuthTransition ? 'Updating…' : 'Require single sign-in'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Local email and password sign-in will be turned off for everyone. People will sign in
            only through your configured identity provider.
          </p>
        </Dialog>
      ) : null}

      {/* Offboard user confirmation dialog */}
      {confirmOffboardUser ? (
        <Dialog
          title={`Offboard ${confirmOffboardUser.displayName}?`}
          busy={busyUserId === confirmOffboardUser.userId}
          onClose={() => setConfirmOffboardUser(null)}
          testId="offboard-user-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={busyUserId === confirmOffboardUser.userId}
                onClick={() => setConfirmOffboardUser(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="identity-confirm-offboard-btn"
                disabled={busyUserId === confirmOffboardUser.userId}
                onClick={() => void handleConfirmOffboard()}
                className="ledger-btn-danger"
              >
                {busyUserId === confirmOffboardUser.userId
                  ? 'Offboarding…'
                  : 'Offboard and revoke keys'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This marks{' '}
            <strong className="font-semibold text-ink">{confirmOffboardUser.email}</strong> as
            offboarded and immediately revokes{' '}
            {pluralize(confirmOffboardUser.activeKeyCount, 'active key')} and all enrolled
            workstations.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
