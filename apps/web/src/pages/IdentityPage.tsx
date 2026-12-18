import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountLinkingPolicy,
  CrossSourceOffboardPolicy,
  DiscoveredIdpGroup,
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpProvider,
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
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  KeyRound,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import {
  createIdpMapping,
  deleteIdpMapping,
  deleteIdpSource,
  discoverIdentityGroups,
  discoverSourceGroups,
  getHierarchy,
  getIdpConfig,
  getIdpMappings,
  getIdpSources,
  getIdpStatus,
  getPaginatedUsers,
  getPartnerConfigs,
  revokeUser,
  runIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpMapping,
  updateIdpSource,
  updateMultiIdpPolicies,
  updateUser,
  type DiscoverIdentityGroupsResponse,
} from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { PrelineEmptyState } from '../components/preline/PrelinePrimitives';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { IdpSetupWizard } from '../components/identity/IdpSetupWizard';
import {
  IdpStatusHeroCard,
  type IdpWizardLaunchMode,
} from '../components/identity/IdpStatusHeroCard';
import { PartnerFederationTab } from '../components/identity/PartnerFederationTab';
import { UserIdentitiesDrawer } from '../components/identity/UserIdentitiesDrawer';
import { cn } from '../utils/cn';
import {
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
  formatSyncModeLabel,
  pluralize,
} from '../utils/format';

type IdentitySubTab = 'mappings' | 'users' | 'partners';
type IdentityUserStatusFilter = 'all' | UserStatus;

type DetailedIdpSyncResult = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function providerTagTone(provider: IdpProvider): 'healthy' | 'cobalt' | 'neutral' {
  if (provider === 'gcp_cloud_identity') return 'healthy';
  if (provider === 'entra_id' || provider === 'generic_oidc') return 'cobalt';
  return 'neutral';
}

function shortProviderBadgeLabel(provider: IdpProvider): string {
  switch (provider) {
    case 'gcp_cloud_identity':
      return 'Google';
    case 'entra_id':
      return 'Entra';
    case 'generic_oidc':
      return 'OIDC';
    case 'standalone_local':
    case 'self_serve':
      return 'Local';
  }
}

function formatPlannedActionTag(action: IdpSyncPlannedActionType): {
  label: string;
  tone: 'healthy' | 'cobalt' | 'blocked' | 'alert';
} {
  switch (action) {
    case 'create':
      return { label: 'CREATE', tone: 'healthy' };
    case 'reactivate':
      return { label: 'REACTIVATE', tone: 'healthy' };
    case 'update':
      return { label: 'UPDATE', tone: 'cobalt' };
    case 'offboard':
      return { label: 'OFFBOARD', tone: 'blocked' };
    case 'skip_admin_suspended':
      return { label: 'PRESERVED (ADMIN)', tone: 'alert' };
    case 'link_identity':
      return { label: 'LINK IDENTITY', tone: 'cobalt' };
    case 'unlink_secondary_identity':
      return { label: 'UNLINK SECONDARY', tone: 'alert' };
    case 'conflict_flagged':
      return { label: 'CONFLICT FLAGGED', tone: 'alert' };
  }
}

interface IdentityPageProps {
  onOpenPeople?: () => void;
  userRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
  onIdpStatusChange?: (status: IdpStatusSummary) => void;
  openWizardNonce?: number;
}

export function IdentityPage({
  onOpenPeople,
  userRole = null,
  capabilities = null,
  onIdpStatusChange,
  openWizardNonce = 0,
}: IdentityPageProps) {
  const { pushToast } = useToast();

  // Core Identity & Multi-IdP state
  const [status, setStatus] = useState<IdpStatusSummary | null>(null);
  const [sources, setSources] = useState<IdpSourceConfig[]>([]);
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
  const [partners, setPartners] = useState<PartnerFederationConfig[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Sub-tab switcher
  const [activeSubTab, setActiveSubTab] = useState<IdentitySubTab>('mappings');

  // Hero card live test & sync actions
  const [testingSourceId, setTestingSourceId] = useState<string | null>(null);
  const [syncingSourceId, setSyncingSourceId] = useState<string | null>(null);
  const [inlineTestResult, setInlineTestResult] = useState<{
    sourceId: string;
    result: IdpLiveTestResponse;
  } | null>(null);

  // 5-Step Setup Wizard modal state
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardMode, setWizardMode] = useState<'add' | 'edit'>('add');
  const [wizardSource, setWizardSource] = useState<IdpSourceConfig | null>(null);
  const [wizardInitialStep, setWizardInitialStep] = useState<1 | 2 | 3 | 4 | undefined>(undefined);
  const lastHandledWizardNonceRef = useRef(0);

  // Multi-IdP Lifecycle Rules Drawer state
  const [policiesDrawerOpen, setPoliciesDrawerOpen] = useState(false);
  const [accountLinkingPolicy, setAccountLinkingPolicy] =
    useState<AccountLinkingPolicy>('verified_email');
  const [multiIdpConflictPolicy, setMultiIdpConflictPolicy] =
    useState<MultiIdpConflictPolicy>('source_priority');
  const [crossSourceOffboardPolicy, setCrossSourceOffboardPolicy] =
    useState<CrossSourceOffboardPolicy>('primary_authoritative');
  const [savingPolicies, setSavingPolicies] = useState(false);
  const [policiesError, setPoliciesError] = useState<string | null>(null);

  // Sub-tab 1: Group Mappings, Discovery & Dry-Run Sync state
  const [mappingSourceFilter, setMappingSourceFilter] = useState<string>('all');
  const [discovering, setDiscovering] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<DiscoverIdentityGroupsResponse | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<DetailedIdpSyncResult | null>(null);
  const [dryRunDrawerOpen, setDryRunDrawerOpen] = useState(false);

  const [mappingDrawerOpen, setMappingDrawerOpen] = useState(false);
  const [editingMapping, setEditingMapping] = useState<IdpGroupMapping | null>(null);
  const [mapSourceId, setMapSourceId] = useState<string>('');
  const [mapProvider, setMapProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [mapGroupId, setMapGroupId] = useState('');
  const [mapGroupName, setMapGroupName] = useState('');
  const [mapBuId, setMapBuId] = useState('');
  const [mapTeamId, setMapTeamId] = useState('');
  const [mapRole, setMapRole] = useState<UserRole>('developer');
  const [mapPriority, setMapPriority] = useState('100');
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [confirmDeleteMappingId, setConfirmDeleteMappingId] = useState<string | null>(null);
  const [deletingMappingId, setDeletingMappingId] = useState<string | null>(null);

  // Sub-tab 2: Users & Multi-IdP Links (1,000+ server-paginated)
  const [usersRes, setUsersRes] = useState<PaginatedUsersResponse | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [debouncedUserSearch, setDebouncedUserSearch] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState<IdentityUserStatusFilter>('active');
  const [userSourceFilter, setUserSourceFilter] = useState('');
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [userPage, setUserPage] = useState(1);
  const [userPageSize, setUserPageSize] = useState(25);
  const [inspectingIdentitiesUser, setInspectingIdentitiesUser] = useState<UserNode | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<UserNode | null>(null);

  // RBAC: IdP Config, Sources, Mappings, Sync & Partner Federation writes require org_admin
  const canManageIdentity = !userRole || userRole === 'org_admin';

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedUserSearch(userSearch.trim());
      setUserPage(1);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [userSearch]);

  const loadUsersPage = useCallback(async () => {
    try {
      const res = await getPaginatedUsers({
        q: debouncedUserSearch || undefined,
        userStatus: userStatusFilter === 'all' ? undefined : userStatusFilter,
        sourceId: userSourceFilter || undefined,
        hasConflict: conflictsOnly ? true : undefined,
        page: userPage,
        pageSize: userPageSize,
        sortBy: 'spend_desc',
      });
      setUsersRes(res);
    } catch {
      // keep previous page on transient error
    }
  }, [
    debouncedUserSearch,
    userStatusFilter,
    userSourceFilter,
    conflictsOnly,
    userPage,
    userPageSize,
  ]);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const [statusRes, sourcesRes, cfg, maps, h, partnerList] = await Promise.all([
          getIdpStatus(),
          getIdpSources(),
          getIdpConfig(),
          getIdpMappings(),
          getHierarchy({ includeUsers: false }),
          getPartnerConfigs().catch(() => []),
        ]);
        setStatus(statusRes);
        setSources(sourcesRes);
        setConfig(cfg);
        setMappings(maps);
        setHierarchy(h);
        setPartners(partnerList);
        onIdpStatusChange?.(statusRes);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load Identity & Access settings');
      } finally {
        setLoading(false);
      }
    },
    [onIdpStatusChange],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    void loadUsersPage();
  }, [loadUsersPage]);

  const handleLaunchWizard = useCallback((modeSpec: IdpWizardLaunchMode) => {
    if (modeSpec.type === 'edit') {
      setWizardMode('edit');
      setWizardSource(modeSpec.source);
      setWizardInitialStep(modeSpec.initialStep ?? 2);
    } else {
      setWizardMode('add');
      setWizardSource(null);
      setWizardInitialStep(1);
    }
    setWizardOpen(true);
  }, []);

  // Respond when AccessWorkspace header pill requests launching setup wizard
  useEffect(() => {
    if (
      openWizardNonce > 0 &&
      openWizardNonce !== lastHandledWizardNonceRef.current &&
      canManageIdentity &&
      !loading
    ) {
      lastHandledWizardNonceRef.current = openWizardNonce;
      const primary = sources.find((s) => s.isPrimary) ?? sources[0] ?? null;
      if (status?.overallStatus === 'not_configured' && primary) {
        handleLaunchWizard({ type: 'edit', source: primary, initialStep: 1 });
      } else {
        handleLaunchWizard({ type: 'add' });
      }
    }
  }, [openWizardNonce, canManageIdentity, loading, sources, status?.overallStatus, handleLaunchWizard]);

  const primaryOrg = hierarchy?.organizations[0];
  const businessUnits = useMemo(() => primaryOrg?.businessUnits ?? [], [primaryOrg]);
  const selectedBU = useMemo(
    () => businessUnits.find((b) => b.buId === mapBuId) ?? businessUnits[0],
    [businessUnits, mapBuId],
  );
  const availableTeams = useMemo(() => selectedBU?.teams ?? [], [selectedBU]);

  const allTeamsFlat = useMemo(() => {
    const out: Array<{
      teamId: string;
      name: string;
      buId: string;
      buName: string;
      userCount: number;
    }> = [];
    for (const bu of businessUnits) {
      for (const team of bu.teams) {
        if (team.active) {
          out.push({
            teamId: team.teamId,
            name: team.name,
            buId: bu.buId,
            buName: bu.name,
            userCount: team.userCount ?? 0,
          });
        }
      }
    }
    return out;
  }, [businessUnits]);

  const teamLookupById = useMemo(() => {
    const map = new Map<string, { name: string; buName: string; userCount: number }>();
    for (const bu of businessUnits) {
      for (const team of bu.teams) {
        map.set(team.teamId, {
          name: team.name,
          buName: bu.name,
          userCount: team.userCount ?? 0,
        });
      }
    }
    return map;
  }, [businessUnits]);

  const sourceById = useMemo(
    () => new Map(sources.map((s) => [s.sourceId, s])),
    [sources],
  );

  const primarySource = useMemo(
    () => sources.find((s) => s.isPrimary) ?? sources[0] ?? null,
    [sources],
  );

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
      return Boolean(
        selectedSrc && selectedSrc.isPrimary && m.idpProvider === selectedSrc.provider,
      );
    });
  }, [mappings, mappingSourceFilter, sourceById]);

  const discoveredGroups: DiscoveredIdpGroup[] = discoverResult?.groups ?? [];

  // Hero Card Handlers
  async function handleRunLiveTest(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setTestingSourceId(source.sourceId);
    try {
      const res = await testIdpConnection({
        sourceId: source.sourceId,
        persistStatus: true,
      });
      setInlineTestResult({ sourceId: source.sourceId, result: res });
      pushToast({
        variant:
          res.overallStatus === 'passed'
            ? 'success'
            : res.overallStatus === 'warning'
              ? 'warning'
              : 'error',
        title: `Live test for "${source.name}": ${res.overallStatus.toUpperCase()}`,
        description: res.message,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Live test failed for "${source.name}"`,
        description: err instanceof Error ? err.message : 'Unable to execute live connection test',
      });
    } finally {
      setTestingSourceId(null);
    }
  }

  async function handleRunSync(dryRun = false, targetSourceId?: string) {
    if (!canManageIdentity) return;
    const syncKey = targetSourceId ?? 'all';
    setSyncingSourceId(syncKey);
    try {
      const res = (targetSourceId
        ? await syncIdpSource(targetSourceId, { dryRun })
        : await runIdpSync({ dryRun })) as DetailedIdpSyncResult;
      setLastSyncResult(res);
      if (dryRun) {
        setDryRunDrawerOpen(true);
      }
      pushToast({
        variant:
          res.actionRequired || res.warning || res.offboardSkippedReason ? 'warning' : 'success',
        title: dryRun
          ? 'Dry-run sync preview ready (no writes performed)'
          : res.syncMode === 'directory_api_live'
            ? 'Live directory sync completed'
            : `Directory sync finished (${formatSyncModeLabel(res.syncMode)})`,
        description: dryRun
          ? `Planned: ${res.plannedCreates ?? 0} create · ${res.plannedUpdates ?? 0} update · ${res.plannedOffboards ?? 0} offboard.`
          : `${pluralize(res.groupsDiscovered, 'group')} · ${res.usersCreated} created · ${res.usersUpdated} updated · ${res.usersOffboarded} offboarded · ${pluralize(res.keysRevoked, 'key')} revoked.`,
      });
      if (!dryRun) {
        await Promise.all([loadData(true), loadUsersPage()]);
      }
    } catch (err) {
      pushToast({
        variant: 'error',
        title: dryRun ? 'Dry-run preview failed' : 'Directory sync failed',
        description: err instanceof Error ? err.message : 'Unable to execute IdP directory sync',
      });
    } finally {
      setSyncingSourceId(null);
    }
  }

  async function handleSetPrimarySource(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    try {
      await updateIdpSource(source.sourceId, { isPrimary: true });
      pushToast({
        variant: 'success',
        title: `Promoted "${source.name}" to Primary IdP`,
        description: `${formatIdpProviderLabel(source.provider)} is now the primary authoritative source.`,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Unable to promote source',
        description: err instanceof Error ? err.message : 'Failed to update primary IdP source',
      });
    }
  }

  async function handleDeleteSource(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    try {
      await deleteIdpSource(source.sourceId);
      if (inlineTestResult?.sourceId === source.sourceId) {
        setInlineTestResult(null);
      }
      if (mappingSourceFilter === source.sourceId) {
        setMappingSourceFilter('all');
      }
      if (userSourceFilter === source.sourceId) {
        setUserSourceFilter('');
      }
      pushToast({
        variant: 'info',
        title: `Removed identity source "${source.name}"`,
      });
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Remove source failed',
        description: err instanceof Error ? err.message : 'Unable to delete identity source',
      });
    }
  }

  // Multi-IdP Policies Drawer Handlers
  function openPoliciesDrawer() {
    setPoliciesError(null);
    setAccountLinkingPolicy(status?.multiIdpPolicies.accountLinkingPolicy ?? 'verified_email');
    setMultiIdpConflictPolicy(status?.multiIdpPolicies.multiIdpConflictPolicy ?? 'source_priority');
    setCrossSourceOffboardPolicy(
      status?.multiIdpPolicies.crossSourceOffboardPolicy ?? 'primary_authoritative',
    );
    setPoliciesDrawerOpen(true);
  }

  async function handleSaveMultiIdpPolicies(e: React.FormEvent) {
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
        title: 'Updated Multi-IdP lifecycle rules',
        description: 'Account linking, conflict precedence, and cross-source offboarding saved.',
      });
      await loadData(true);
    } catch (err) {
      setPoliciesError(
        err instanceof Error ? err.message : 'Unable to update Multi-IdP lifecycle rules',
      );
    } finally {
      setSavingPolicies(false);
    }
  }

  // Group Discovery & Mapping CRUD Handlers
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
            ? `Discovered ${pluralize(res.groups.length, 'live IdP group')}`
            : `Group discovery finished (${formatSyncModeLabel(res.syncMode)})`,
        description:
          res.warning ?? 'Click any discovered group chip below to prefill a mapping rule.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Group discovery failed',
        description: err instanceof Error ? err.message : 'Unable to discover live IdP groups',
      });
    } finally {
      setDiscovering(false);
    }
  }

  function openMappingDrawerWithGroup(group?: DiscoveredIdpGroup) {
    setEditingMapping(null);
    const preferredSource =
      (mappingSourceFilter !== 'all' ? sourceById.get(mappingSourceFilter) : null) ??
      (group ? sources.find((s) => s.provider === group.provider) : null) ??
      primarySource;
    setMapSourceId(preferredSource?.sourceId ?? '');
    setMapProvider(group?.provider ?? preferredSource?.provider ?? config?.activeProvider ?? 'gcp_cloud_identity');
    setMapGroupId(group?.groupId ?? '');
    setMapGroupName(group?.displayName ?? '');
    setMapRole('developer');
    setMapPriority('100');
    setMappingError(null);
    setMappingDrawerOpen(true);
  }

  function openEditMappingDrawer(mapping: IdpGroupMapping) {
    setEditingMapping(mapping);
    const matchedSource =
      (mapping.sourceId ? sourceById.get(mapping.sourceId) : null) ??
      sources.find((s) => s.provider === mapping.idpProvider && s.isPrimary) ??
      sources.find((s) => s.provider === mapping.idpProvider) ??
      null;
    setMapSourceId(mapping.sourceId ?? matchedSource?.sourceId ?? '');
    setMapProvider(mapping.idpProvider);
    setMapGroupId(mapping.idpGroupId);
    setMapGroupName(mapping.idpGroupName);
    setMapBuId(mapping.buId);
    setMapTeamId(mapping.teamId);
    setMapRole(mapping.assignedRole);
    setMapPriority(String(mapping.priority));
    setMappingError(null);
    setMappingDrawerOpen(true);
  }

  async function handleSaveMapping(e: React.FormEvent) {
    e.preventDefault();
    if (!primaryOrg || !canManageIdentity) return;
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
        pushToast({
          variant: 'success',
          title: `Updated mapping "${mapGroupName.trim()}"`,
          description: 'Updated source, team, role, and priority rules for subsequent logins and syncs.',
        });
      } else {
        await createIdpMapping({
          sourceId: mapSourceId || null,
          idpProvider: effectiveProvider,
          idpGroupId: mapGroupId.trim(),
          idpGroupName: mapGroupName.trim(),
          orgId: primaryOrg.orgId,
          buId: mapBuId,
          teamId: mapTeamId,
          assignedRole: mapRole,
          priority: numericPriority,
        });
        pushToast({
          variant: 'success',
          title: `Mapping rule "${mapGroupName.trim()}" added`,
          description: 'New SSO logins and directory syncs matching this group inherit the target Team budget.',
        });
      }
      setMappingDrawerOpen(false);
      setEditingMapping(null);
      setMapGroupId('');
      setMapGroupName('');
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      setMappingError(
        err instanceof Error
          ? err.message
          : editingMapping
            ? 'Failed to update group mapping'
            : 'Failed to create group mapping',
      );
    } finally {
      setSavingMapping(false);
    }
  }

  async function handleDeleteMapping(mapping: IdpGroupMapping) {
    if (!canManageIdentity) return;
    setDeletingMappingId(mapping.mappingId);
    try {
      await deleteIdpMapping(mapping.mappingId);
      setConfirmDeleteMappingId(null);
      pushToast({
        variant: 'info',
        title: `Removed mapping "${mapping.idpGroupName}"`,
      });
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete mapping',
      });
    } finally {
      setDeletingMappingId(null);
    }
  }

  async function handleInstantOffboard(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Instant offboard & key revocation from Identity & Access console',
        offboard: true,
      });
      pushToast({
        variant: 'warning',
        title: `Revoked & offboarded ${user.displayName}`,
        description: `${pluralize(res.revokedKeysCount, 'active virtual key')} immediately invalidated.`,
      });
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke user keys',
      });
    } finally {
      setBusyUserId(null);
      setConfirmOffboardUser(null);
    }
  }

  async function handleReactivateUser(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({
        variant: 'success',
        title: `Reactivated ${user.displayName}`,
        description: `${user.email} is now active across the gateway and Developer Portal.`,
      });
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Reactivation failed',
        description: err instanceof Error ? err.message : 'Unable to reactivate user',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  if (loading && !status) return <LoadingLedger rows={6} />;
  if (error && !status) return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  if (!status) return null;

  const syncIsFullyHealthy =
    lastSyncResult?.syncMode === 'directory_api_live' &&
    !lastSyncResult.warning &&
    !lastSyncResult.actionRequired;
  const conflictCount = status.directorySync.identityConflictCount;
  const totalUsersBadge = usersRes?.facets.active ?? status.directorySync.activeUsersCount;
  const activeSyncTargetSourceId =
    mappingSourceFilter !== 'all' ? mappingSourceFilter : undefined;

  return (
    <div className="space-y-6" data-testid="identity-page">
      {/* 1. Status-First Multi-IdP Hero Card */}
      <IdpStatusHeroCard
        status={status}
        sources={sources}
        canManageIdentity={canManageIdentity}
        testingSourceId={testingSourceId}
        syncingSourceId={syncingSourceId}
        inlineTestResult={inlineTestResult}
        onCloseInlineTest={() => setInlineTestResult(null)}
        onLaunchWizard={handleLaunchWizard}
        onRunLiveTest={(src) => void handleRunLiveTest(src)}
        onRunSync={(srcId) => void handleRunSync(false, srcId)}
        onSetPrimarySource={(src) => void handleSetPrimarySource(src)}
        onDeleteSource={(src) => void handleDeleteSource(src)}
        onOpenPoliciesDrawer={openPoliciesDrawer}
      />

      {!canManageIdentity ? (
        <div
          data-testid="identity-bu-admin-readonly-note"
          className="rounded-lg border border-line bg-paper px-4 py-2.5 text-xs text-mid"
        >
          <strong className="font-semibold text-ink">Read-only view:</strong> Platform-wide
          Identity Provider configuration, directory sync, and group mappings are managed by org
          admins. You can still inspect user identity links or offboard users in your Business Unit.
        </div>
      ) : null}

      {/* 2. Clean 3-Tab Preline Underline Sub-Switcher */}
      <div className="border-b border-line">
        <div
          role="tablist"
          aria-label="Identity workspace sections"
          className="-mb-px flex max-w-full items-center gap-5 overflow-x-auto whitespace-nowrap no-scrollbar text-[13px]"
        >
          <button
            type="button"
            id="identity-subtab-mappings"
            data-testid="identity-subtab-mappings"
            role="tab"
            aria-selected={activeSubTab === 'mappings'}
            onClick={() => setActiveSubTab('mappings')}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
              activeSubTab === 'mappings'
                ? 'border-plot font-semibold text-plot'
                : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            Group Mappings &amp; Sync
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px]',
                activeSubTab === 'mappings'
                  ? 'bg-accent-subtle text-plot'
                  : 'bg-well text-mid',
              )}
            >
              {mappings.length}
            </span>
          </button>

          <button
            type="button"
            id="identity-subtab-users"
            data-testid="identity-subtab-users"
            role="tab"
            aria-selected={activeSubTab === 'users'}
            onClick={() => setActiveSubTab('users')}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
              activeSubTab === 'users'
                ? 'border-plot font-semibold text-plot'
                : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            Users &amp; Multi-IdP Links
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px]',
                activeSubTab === 'users'
                  ? 'bg-accent-subtle text-plot'
                  : 'bg-well text-mid',
              )}
            >
              {totalUsersBadge.toLocaleString('en-US')}
            </span>
            {conflictCount > 0 ? (
              <span
                data-testid="identity-users-conflict-badge"
                className="rounded-full border border-status-alert-border bg-status-alert-bg px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-status-alert"
              >
                {pluralize(conflictCount, 'conflict')}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            id="identity-subtab-partners"
            data-testid="identity-subtab-partners"
            role="tab"
            aria-selected={activeSubTab === 'partners'}
            onClick={() => setActiveSubTab('partners')}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-1 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
              activeSubTab === 'partners'
                ? 'border-plot font-semibold text-plot'
                : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            Partner Portals (ThaID)
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px]',
                activeSubTab === 'partners'
                  ? 'bg-accent-subtle text-plot'
                  : 'bg-well text-mid',
              )}
            >
              {partners.length}
            </span>
          </button>
        </div>
      </div>

      {/* ================================================================= */}
      {/* SUB-TAB 1: GROUP MAPPINGS & SYNC                                  */}
      {/* ================================================================= */}
      {activeSubTab === 'mappings' ? (
        <div data-testid="identity-panel-mappings" className="space-y-4">
          {/* Honest Directory Sync Result Banner */}
          {lastSyncResult ? (
            <div
              data-testid="idp-sync-banner"
              className={`space-y-2 rounded-xl border px-4 py-3 text-xs ${
                syncIsFullyHealthy
                  ? 'border-status-healthy-border bg-positive-soft/60'
                  : lastSyncResult.syncMode === 'standalone_local' &&
                      !lastSyncResult.warning &&
                      !lastSyncResult.actionRequired
                    ? 'border-line bg-paper'
                    : 'border-status-alert-border bg-status-alert-bg/55'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {syncIsFullyHealthy ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />
                  ) : (
                    <AlertTriangle
                      className="h-4 w-4 shrink-0 text-status-alert"
                      strokeWidth={1.75}
                    />
                  )}
                  <span className="font-semibold text-ink">
                    {lastSyncResult.dryRun ? 'Dry-run preview' : 'Directory sync'} (
                    {lastSyncResult.sourceName ?? formatIdpProviderLabel(lastSyncResult.provider)})
                    at {formatDateTime(lastSyncResult.syncedAt)}
                  </span>
                  {lastSyncResult.dryRun ? (
                    <StatusTag label="DRY RUN · NO WRITES" tone="cobalt" mono />
                  ) : null}
                  <StatusTag
                    label={formatSyncModeLabel(lastSyncResult.syncMode)}
                    tone={
                      lastSyncResult.syncMode === 'directory_api_live'
                        ? 'healthy'
                        : lastSyncResult.syncMode === 'jit_claims_only'
                          ? 'alert'
                          : 'neutral'
                    }
                    mono
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-tabular text-ink">
                    {lastSyncResult.dryRun
                      ? `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.plannedCreates ?? 0} create · ${lastSyncResult.plannedUpdates ?? 0} update · ${lastSyncResult.plannedOffboards ?? 0} offboard`
                      : `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.usersCreated} created · ${lastSyncResult.usersUpdated} updated · ${lastSyncResult.usersOffboarded} offboarded · ${lastSyncResult.keysRevoked} revoked`}
                  </span>
                  {lastSyncResult.dryRun ? (
                    <button
                      type="button"
                      id="btn-open-dryrun-diff"
                      data-testid="btn-open-dryrun-diff"
                      onClick={() => setDryRunDrawerOpen(true)}
                      className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                    >
                      View Planned Diff ({lastSyncResult.plannedActions?.length ?? 0})
                    </button>
                  ) : null}
                </div>
              </div>

              {lastSyncResult.offboardSkippedReason ? (
                <p className="text-status-alert">
                  <strong className="font-semibold">Offboarding guard:</strong>{' '}
                  {lastSyncResult.offboardSkippedReason}
                </p>
              ) : null}
              {lastSyncResult.warning ? (
                <p className="text-ink">{lastSyncResult.warning}</p>
              ) : null}
              {lastSyncResult.actionRequired ? (
                <p className="leading-relaxed text-mid">
                  <strong className="font-semibold text-status-alert">Action Required:</strong>{' '}
                  {lastSyncResult.actionRequired}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* Live Discovered Groups Result Banner */}
          {discoverResult ? (
            <div
              data-testid="idp-discover-banner"
              className={`space-y-2.5 rounded-xl border px-4 py-3 text-xs ${
                discoverResult.syncMode === 'directory_api_live' && !discoverResult.warning
                  ? 'border-status-healthy-border bg-positive-soft/45'
                  : discoverResult.warning || discoverResult.actionRequired
                    ? 'border-status-alert-border bg-status-alert-bg/45'
                    : 'border-line bg-paper'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-ink">
                    Live Group Discovery (
                    {discoverResult.sourceName ?? formatIdpProviderLabel(discoverResult.provider)})
                  </span>
                  <StatusTag
                    label={formatSyncModeLabel(discoverResult.syncMode)}
                    tone={
                      discoverResult.syncMode === 'directory_api_live'
                        ? 'healthy'
                        : discoverResult.syncMode === 'jit_claims_only'
                          ? 'alert'
                          : 'neutral'
                    }
                    mono
                  />
                  <StatusTag
                    label={`${discoverResult.groups.length} GROUPS`}
                    tone={discoverResult.groups.length > 0 ? 'cobalt' : 'neutral'}
                    mono
                  />
                </div>
                {discoverResult.controlPlaneServiceAccountEmail ? (
                  <span className="font-mono-tabular text-[11px] text-muted">
                    SA: {discoverResult.controlPlaneServiceAccountEmail}
                  </span>
                ) : null}
              </div>

              {discoverResult.warning ? <p className="text-ink">{discoverResult.warning}</p> : null}
              {discoverResult.actionRequired ? (
                <p className="leading-relaxed text-mid">
                  <strong className="font-semibold text-status-alert">Action Required:</strong>{' '}
                  {discoverResult.actionRequired}
                </p>
              ) : null}

              {discoverResult.groups.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {discoverResult.groups.map((g) => (
                    <button
                      key={`${g.provider}-${g.groupId}`}
                      type="button"
                      onClick={() => openMappingDrawerWithGroup(g)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-[11px] transition-colors hover:border-plot hover:text-plot"
                    >
                      <Plus className="h-3 w-3 text-plot" strokeWidth={2} />
                      <span className="font-medium text-ink">{g.displayName}</span>
                      <code className="font-mono-tabular text-[10px] text-muted">{g.groupId}</code>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <section className="ledger-surface overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div>
                <h2 className="text-[14.5px] font-semibold text-ink">
                  IdP Group → Business Unit &amp; Team Mapping Rules
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  Deterministic priority ordering resolves OIDC group claims and directory sync
                  memberships to exact budget hierarchy scopes.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {sources.length > 1 ? (
                  <select
                    aria-label="Filter mappings by identity source"
                    data-testid="mappings-source-filter"
                    value={mappingSourceFilter}
                    onChange={(e) => setMappingSourceFilter(e.target.value)}
                    className="ledger-input h-8 w-44 py-1 text-xs"
                  >
                    <option value="all">All Identity Sources</option>
                    {sources.map((s) => (
                      <option key={s.sourceId} value={s.sourceId}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                ) : null}

                {canManageIdentity ? (
                  <>
                    <button
                      type="button"
                      id="btn-discover-idp-groups"
                      data-testid="btn-discover-idp-groups"
                      disabled={discovering}
                      onClick={() => void handleDiscoverGroups()}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <Search
                        className={`h-3.5 w-3.5 ${discovering ? 'animate-pulse' : ''}`}
                        strokeWidth={1.75}
                      />
                      {discovering ? 'Discovering…' : 'Discover Live Groups'}
                    </button>
                    <button
                      type="button"
                      id="btn-dryrun-idp-sync"
                      data-testid="btn-dryrun-idp-sync"
                      disabled={Boolean(syncingSourceId)}
                      onClick={() => void handleRunSync(true, activeSyncTargetSourceId)}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      Preview Sync (Dry Run)
                    </button>
                    <button
                      type="button"
                      id="btn-run-idp-sync"
                      data-testid="btn-run-idp-sync"
                      disabled={Boolean(syncingSourceId)}
                      onClick={() => void handleRunSync(false, activeSyncTargetSourceId)}
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${syncingSourceId ? 'animate-spin' : ''}`}
                        strokeWidth={1.75}
                      />
                      {syncingSourceId ? 'Syncing…' : 'Run Live Sync'}
                    </button>
                    <button
                      type="button"
                      id="btn-add-mapping"
                      data-testid="btn-add-mapping"
                      onClick={() => openMappingDrawerWithGroup()}
                      className="ledger-btn-primary h-8 px-3 text-xs"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                      Add Mapping
                    </button>
                  </>
                ) : (
                  <StatusTag label="ORG ADMIN TO EDIT" tone="neutral" mono />
                )}
              </div>
            </div>

            {filteredMappings.length === 0 ? (
              <PrelineEmptyState
                title="No IdP group mappings configured"
                description="Discover live groups or create a rule binding a Google Group, Microsoft Entra Security Group, or OIDC claim to a Business Unit and Team."
                actionLabel={canManageIdentity ? 'Add Mapping' : undefined}
                onAction={canManageIdentity ? () => openMappingDrawerWithGroup() : undefined}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[800px] border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th">Source &amp; Provider</th>
                      <th className="ledger-th">IdP Group Name &amp; Object ID</th>
                      <th className="ledger-th">Target BU / Team</th>
                      <th className="ledger-th">Assigned Role</th>
                      <th className="ledger-th text-right">Priority</th>
                      <th className="ledger-th text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filteredMappings.map((m) => {
                      const mappedTeamInfo = teamLookupById.get(m.teamId);
                      const mappedUserCount = mappedTeamInfo?.userCount ?? 0;
                      const isConfirmingDelete = confirmDeleteMappingId === m.mappingId;
                      const boundSource = m.sourceId ? sourceById.get(m.sourceId) : null;

                      return (
                        <tr
                          key={m.mappingId}
                          data-testid={`mapping-row-${m.mappingId}`}
                          className="hover:bg-surface-hover"
                        >
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <StatusTag
                                label={formatIdpProviderLabel(m.idpProvider)}
                                tone={providerTagTone(m.idpProvider)}
                              />
                              {boundSource &&
                              boundSource.name.trim().toLowerCase() !==
                                formatIdpProviderLabel(m.idpProvider).trim().toLowerCase() ? (
                                <span className="rounded border border-line bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-ink">
                                  {boundSource.name}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-3.5 py-3">
                            <p className="font-semibold text-ink">{m.idpGroupName}</p>
                            <p className="font-mono-tabular text-[11px] text-muted">
                              {m.idpGroupId}
                            </p>
                          </td>
                          <td className="px-3.5 py-3">
                            <div>
                              <span className="font-medium text-ink">
                                {m.buName ?? m.buId}
                              </span>
                              <span className="mx-1.5 text-muted">/</span>
                              <span className="text-mid">{m.teamName ?? m.teamId}</span>
                            </div>
                            <p className="mt-0.5 font-mono-tabular text-[10.5px] text-muted">
                              {mappedUserCount} user{mappedUserCount === 1 ? '' : 's'} in team
                            </p>
                          </td>
                          <td className="px-3.5 py-3 text-mid">
                            {formatRoleLabel(m.assignedRole)}
                          </td>
                          <td className="px-3.5 py-3 text-right font-mono-tabular text-mid">
                            {m.priority}
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            {canManageIdentity ? (
                              isConfirmingDelete ? (
                                <div
                                  data-testid={`confirm-delete-mapping-box-${m.mappingId}`}
                                  className="inline-flex flex-wrap items-center justify-end gap-1.5"
                                >
                                  <span className="font-mono-tabular text-[10.5px] text-status-blocked">
                                    {mappedUserCount} user{mappedUserCount === 1 ? '' : 's'} in team
                                  </span>
                                  <button
                                    type="button"
                                    data-testid={`confirm-delete-mapping-${m.mappingId}`}
                                    disabled={deletingMappingId === m.mappingId}
                                    onClick={() => void handleDeleteMapping(m)}
                                    className="rounded-lg bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-600 dark:hover:bg-red-500"
                                  >
                                    {deletingMappingId === m.mappingId ? 'Deleting…' : 'Confirm'}
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`cancel-delete-mapping-${m.mappingId}`}
                                    onClick={() => setConfirmDeleteMappingId(null)}
                                    className="rounded-md border border-line bg-card px-2 py-1 text-[11px] text-mid hover:bg-well"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    id={`edit-mapping-${m.mappingId}`}
                                    data-testid={`edit-mapping-${m.mappingId}`}
                                    onClick={() => openEditMappingDrawer(m)}
                                    aria-label={`Edit mapping ${m.idpGroupName}`}
                                    className="rounded-md border border-line bg-card p-1.5 text-muted transition-colors hover:border-plot hover:text-ink"
                                  >
                                    <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  </button>
                                  <button
                                    type="button"
                                    id={`delete-mapping-${m.mappingId}`}
                                    data-testid={`delete-mapping-${m.mappingId}`}
                                    onClick={() => setConfirmDeleteMappingId(m.mappingId)}
                                    aria-label={`Delete mapping ${m.idpGroupName}`}
                                    className="rounded-md border border-line bg-card p-1.5 text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  </button>
                                </div>
                              )
                            ) : (
                              <span className="text-[11px] text-muted">Read-only</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      ) : null}

      {/* ================================================================= */}
      {/* SUB-TAB 2: USERS & MULTI-IDP LINKS (1,000+ SERVER-PAGINATED)      */}
      {/* ================================================================= */}
      {activeSubTab === 'users' ? (
        <section
          data-testid="identity-panel-users"
          className="ledger-surface overflow-hidden"
        >
          <div className="space-y-3 border-b border-line px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-[14.5px] font-semibold text-ink">
                  Users, Linked IdP Identities &amp; Instant Offboarding
                </h2>
                <p className="mt-0.5 text-xs text-muted">
                  1 canonical user shares 1 unified budget cap across all linked identity providers.
                  Revoking a user blocks gateway access within 1 second.
                </p>
              </div>

              {onOpenPeople ? (
                <button
                  type="button"
                  onClick={onOpenPeople}
                  className="ledger-btn-secondary h-8 px-2.5 text-xs"
                >
                  Full People directory
                  <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              {/* Account Status Segmented Filter (Defaults to Active) */}
              <div
                role="group"
                aria-label="Filter users by account status"
                data-testid="identity-users-status-filter"
                className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well p-0.5 text-xs"
              >
                {(
                  [
                    { id: 'active', label: 'Active', count: usersRes?.facets.active },
                    { id: 'suspended', label: 'Suspended', count: usersRes?.facets.suspended },
                    { id: 'offboarded', label: 'Offboarded', count: usersRes?.facets.offboarded },
                    { id: 'all', label: 'All', count: usersRes?.facets.total },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`identity-users-status-${opt.id}`}
                    aria-pressed={userStatusFilter === opt.id}
                    onClick={() => {
                      setUserStatusFilter(opt.id);
                      setUserPage(1);
                    }}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors',
                      userStatusFilter === opt.id
                        ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                        : 'text-mid hover:text-ink',
                    )}
                  >
                    <span>{opt.label}</span>
                    {opt.count !== undefined ? (
                      <span className="font-mono-tabular text-[10.5px] text-muted">
                        {opt.count.toLocaleString('en-US')}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-full sm:w-56">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                  <input
                    type="text"
                    aria-label="Search users by name or email"
                    data-testid="identity-users-search"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="Search name or email…"
                    className="preline-search-soft h-8 min-h-8 pl-8.5 text-xs"
                  />
                </div>

                {sources.length > 0 ? (
                  <select
                    aria-label="Filter users by identity source"
                    data-testid="identity-users-source-filter"
                    value={userSourceFilter}
                    onChange={(e) => {
                      setUserSourceFilter(e.target.value);
                      setUserPage(1);
                    }}
                    className="ledger-input h-8 w-44 py-1 text-xs"
                  >
                    <option value="">All Identity Sources</option>
                    {sources.map((s) => (
                      <option key={s.sourceId} value={s.sourceId}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                ) : null}

                <button
                  type="button"
                  data-testid="identity-users-conflicts-toggle"
                  aria-pressed={conflictsOnly}
                  onClick={() => {
                    setConflictsOnly((prev) => !prev);
                    setUserPage(1);
                  }}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors',
                    conflictsOnly
                      ? 'border-status-alert-border bg-status-alert-bg text-status-alert'
                      : 'border-line bg-card text-mid hover:bg-well hover:text-ink',
                  )}
                >
                  <AlertTriangle className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Conflicts Only
                  {conflictCount > 0 ? (
                    <span className="rounded bg-status-alert/15 px-1 font-mono-tabular text-[10.5px]">
                      {conflictCount}
                    </span>
                  ) : null}
                </button>
              </div>
            </div>
          </div>

          {usersRes && usersRes.items.length === 0 ? (
            <PrelineEmptyState
              title={
                conflictsOnly
                  ? 'No unresolved multi-IdP identity conflicts'
                  : 'No users match the current filters'
              }
              description={
                conflictsOnly
                  ? 'All linked user accounts have a clear authoritative identity source.'
                  : 'Try switching the account status filter or clearing the search query.'
              }
              actionLabel={
                userSearch || userSourceFilter || conflictsOnly || userStatusFilter !== 'all'
                  ? 'Show All Users'
                  : undefined
              }
              onAction={
                userSearch || userSourceFilter || conflictsOnly || userStatusFilter !== 'all'
                  ? () => {
                      setUserSearch('');
                      setUserSourceFilter('');
                      setUserStatusFilter('all');
                      setConflictsOnly(false);
                      setUserPage(1);
                    }
                  : undefined
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[840px] border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <th className="ledger-th">User</th>
                    <th className="ledger-th">BU / Team &amp; Role</th>
                    <th className="ledger-th">Linked IdPs &amp; Active Keys</th>
                    <th className="ledger-th">Status</th>
                    <th className="ledger-th text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {(usersRes?.items ?? []).map((user) => {
                    const linkedProviders =
                      user.linkedProviders && user.linkedProviders.length > 0
                        ? user.linkedProviders
                        : [user.idpProvider];
                    const linkedCount = user.linkedIdentitiesCount ?? linkedProviders.length;
                    const isMultiProvider = linkedProviders.length > 1;

                    return (
                      <tr
                        key={user.userId}
                        data-testid={`identity-user-${user.userId}`}
                        className="hover:bg-surface-hover"
                      >
                        <td className="px-3.5 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-ink">{user.displayName}</span>
                            {user.identityConflict ? (
                              <StatusTag label="Conflict" tone="alert" />
                            ) : null}
                          </div>
                          <p className="font-mono-tabular text-[11px] text-muted">{user.email}</p>
                        </td>

                        <td className="px-3.5 py-3">
                          <p className="text-ink">
                            {user.buName} <span className="text-muted">/</span> {user.teamName}
                          </p>
                          <p className="text-[11px] text-muted">
                            {formatRoleLabel(user.role)}
                            {user.authoritativeSourceName
                              ? ` · Auth: ${user.authoritativeSourceName}`
                              : ''}
                          </p>
                        </td>

                        <td className="px-3.5 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isMultiProvider ? (
                              <StatusTag
                                label={linkedProviders
                                  .map((p) => shortProviderBadgeLabel(p))
                                  .join(' + ')}
                                tone="cobalt"
                              />
                            ) : (
                              <StatusTag
                                label={formatIdpProviderLabel(linkedProviders[0])}
                                tone={providerTagTone(linkedProviders[0])}
                              />
                            )}
                            {user.activeKeyCount === 0 ? (
                              <span className="text-muted">0 keys</span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded border border-line bg-paper px-1.5 py-0.5 font-mono-tabular text-[11px] font-medium text-ink">
                                <KeyRound className="h-3 w-3 text-plot" strokeWidth={1.75} />
                                {user.activeKeyCount}
                              </span>
                            )}
                            <span className="font-mono-tabular text-[10.5px] text-muted">
                              Synced {formatRelativeTime(user.lastIdpSyncAt)}
                            </span>
                          </div>
                        </td>

                        <td className="px-3.5 py-3">
                          <UserStatusTag status={user.userStatus} />
                        </td>

                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`btn-user-identities-${user.userId}`}
                              onClick={() => setInspectingIdentitiesUser(user)}
                              className={cn(
                                'ledger-btn-secondary h-7 px-2.5 text-[11.5px]',
                                user.identityConflict &&
                                  'border-status-alert-border bg-status-alert-bg/45 text-status-alert hover:bg-status-alert-bg',
                              )}
                            >
                              <Link2 className="h-3 w-3" strokeWidth={1.75} />
                              Identities ({linkedCount})
                            </button>

                            {user.userStatus === 'offboarded' || user.userStatus === 'suspended' ? (
                              <button
                                type="button"
                                id={`btn-reactivate-user-${user.userId}`}
                                data-testid={`btn-reactivate-user-${user.userId}`}
                                disabled={busyUserId === user.userId}
                                onClick={() => void handleReactivateUser(user)}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-status-healthy-border bg-positive-soft/75 px-2.5 text-[11.5px] font-medium text-positive transition-colors hover:bg-positive-soft disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                                {busyUserId === user.userId ? 'Reactivating…' : 'Reactivate'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                id={`btn-revoke-user-${user.userId}`}
                                data-testid={`btn-revoke-user-${user.userId}`}
                                disabled={busyUserId === user.userId}
                                onClick={() => setConfirmOffboardUser(user)}
                                className="ledger-btn-danger h-7 px-2.5 text-[11.5px]"
                              >
                                <ShieldOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                                Offboard
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {usersRes ? (
            <PaginationBar
              page={usersRes.page}
              pageSize={usersRes.pageSize}
              total={usersRes.total}
              totalPages={usersRes.totalPages}
              itemLabel="users"
              onPageChange={setUserPage}
              onPageSizeChange={(sz) => {
                setUserPageSize(sz);
                setUserPage(1);
              }}
            />
          ) : null}
        </section>
      ) : null}

      {/* ================================================================= */}
      {/* SUB-TAB 3: PARTNER PORTALS (THAID)                                */}
      {/* ================================================================= */}
      {activeSubTab === 'partners' ? (
        <PartnerFederationTab
          partners={partners}
          allTeamsFlat={allTeamsFlat}
          defaultTeamId={config?.defaultTeamId ?? null}
          canManagePartners={canManageIdentity}
          capabilities={capabilities}
          onRefresh={async () => {
            await loadData(true);
          }}
        />
      ) : null}

      {/* ================================================================= */}
      {/* DRAWERS & MODALS                                                  */}
      {/* ================================================================= */}

      {/* 5-Step Guided IdP Setup & Reconfiguration Wizard */}
      <IdpSetupWizard
        open={wizardOpen}
        mode={wizardMode}
        existingSource={wizardSource}
        initialStep={wizardInitialStep}
        existingSources={sources}
        existingMappings={mappings}
        capabilities={capabilities}
        businessUnits={businessUnits}
        allTeamsFlat={allTeamsFlat}
        status={status}
        onClose={() => setWizardOpen(false)}
        onApplied={async () => {
          await Promise.all([loadData(true), loadUsersPage()]);
        }}
      />

      {/* User Multi-IdP Identities & Conflict Resolution Drawer */}
      <UserIdentitiesDrawer
        user={inspectingIdentitiesUser}
        sources={sources}
        allTeamsFlat={allTeamsFlat}
        canManageIdentity={canManageIdentity}
        onClose={() => setInspectingIdentitiesUser(null)}
        onChanged={async () => {
          await Promise.all([loadData(true), loadUsersPage()]);
        }}
      />

      {/* Multi-IdP User Lifecycle Governance Drawer */}
      <SlideOverDrawer
        open={policiesDrawerOpen}
        onClose={() => setPoliciesDrawerOpen(false)}
        title="Multi-IdP User Lifecycle Rules"
        subtitle="Control how users present across multiple identity providers are linked, reconciled, and offboarded."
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
              {savingPolicies ? 'Saving…' : 'Save Lifecycle Rules'}
            </button>
          </>
        }
      >
        <form
          id="multi-idp-policies-form"
          onSubmit={handleSaveMultiIdpPolicies}
          className="space-y-5"
        >
          {policiesError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {policiesError}
            </div>
          ) : null}

          <div className="space-y-2">
            <label htmlFor="policy-account-linking" className="ledger-label">
              Account Linking Policy
            </label>
            <select
              id="policy-account-linking"
              data-testid="policy-account-linking"
              value={accountLinkingPolicy}
              onChange={(e) => setAccountLinkingPolicy(e.target.value as AccountLinkingPolicy)}
              className="ledger-input"
            >
              <option value="verified_email">
                Verified Email — Consolidate into 1 canonical user &amp; 1 budget cap (Recommended)
              </option>
              <option value="strict_per_source">
                Strict Per-Source — Reject cross-source email linking unless pre-linked
              </option>
            </select>
            <p className="ledger-hint">
              {accountLinkingPolicy === 'verified_email'
                ? 'When a user signs in or syncs from a second IdP with the same verified email, both identities bind to one canonical user so spend and caps never duplicate.'
                : 'Prevents automatic cross-IdP consolidation by email; each identity source remains isolated unless explicitly linked.'}
            </p>
          </div>

          <div className="space-y-2">
            <label htmlFor="policy-conflict-precedence" className="ledger-label">
              Conflict Precedence (When 2 IdPs Disagree on Team or Role)
            </label>
            <select
              id="policy-conflict-precedence"
              data-testid="policy-conflict-precedence"
              value={multiIdpConflictPolicy}
              onChange={(e) => setMultiIdpConflictPolicy(e.target.value as MultiIdpConflictPolicy)}
              className="ledger-input"
            >
              <option value="source_priority">
                Source Priority — Higher-priority (lower rank #) IdP wins automatically
              </option>
              <option value="highest_privilege">
                Highest Privilege — Keep the more privileged role across linked sources
              </option>
              <option value="manual_review">
                Manual Review — Flag conflicts for Org Admin approval before reassigning
              </option>
            </select>
            <p className="ledger-hint">
              {multiIdpConflictPolicy === 'source_priority'
                ? 'Deterministic enterprise default: the Primary IdP (or lowest priority number) always governs Team and Role assignments.'
                : multiIdpConflictPolicy === 'highest_privilege'
                  ? 'Retains the higher RBAC role when two mapped IdP groups assign different roles to the same user.'
                  : 'Keeps current access intact and raises an amber Conflict flag in the Users tab so an Org Admin can choose the authoritative source.'}
            </p>
          </div>

          <div className="space-y-2">
            <label htmlFor="policy-cross-offboard" className="ledger-label">
              Cross-Source Offboarding Policy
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
                Primary Authoritative — Offboard when removed from Primary IdP; unlink secondary only
              </option>
              <option value="all_sources_absent">
                All Sources Absent — Offboard only when absent from every enabled IdP
              </option>
            </select>
            <p className="ledger-hint">
              {crossSourceOffboardPolicy === 'primary_authoritative'
                ? 'Removal from the Primary corporate directory immediately offboards the user and revokes all keys; removal from a secondary IdP unlinks that identity without revoking corporate access.'
                : 'A user remains active as long as at least one enabled IdP still maps them to an authorized group.'}
            </p>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Add / Edit Group Mapping Drawer (with Multi-IdP Source Selector) */}
      <SlideOverDrawer
        open={mappingDrawerOpen}
        onClose={() => {
          setMappingDrawerOpen(false);
          setEditingMapping(null);
        }}
        title={
          editingMapping
            ? `Edit IdP Group Mapping — ${editingMapping.idpGroupName}`
            : 'Add IdP Group Mapping Rule'
        }
        subtitle={
          editingMapping
            ? 'Update the identity source, target Business Unit, Team, RBAC role, or evaluation priority.'
            : 'Maps an IdP security group claim to a Business Unit, Team, and default RBAC role.'
        }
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
              id="mapping-submit-btn"
              data-testid="mapping-submit-btn"
              className="ledger-btn-primary"
              disabled={savingMapping}
            >
              {savingMapping
                ? editingMapping
                  ? 'Saving…'
                  : 'Creating…'
                : editingMapping
                  ? 'Save Mapping Changes'
                  : 'Save Mapping Rule'}
            </button>
          </>
        }
      >
        <form id="add-mapping-form" onSubmit={handleSaveMapping} className="space-y-4">
          {mappingError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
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
                Identity Source
              </label>
              <select
                id="map-source"
                data-testid="map-source"
                value={mapSourceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setMapSourceId(nextId);
                  const matched = sourceById.get(nextId);
                  if (matched && !editingMapping) {
                    setMapProvider(matched.provider);
                  }
                }}
                className="ledger-input"
              >
                <option value="">— Match any source for provider —</option>
                {sources
                  .filter((s) => !editingMapping || s.provider === editingMapping.idpProvider)
                  .map((s) => (
                    <option key={s.sourceId} value={s.sourceId}>
                      {s.name} ({formatIdpProviderLabel(s.provider)}
                      {s.isPrimary ? ' · Primary' : ` · P${s.priority}`})
                    </option>
                  ))}
              </select>
            </div>
          ) : null}

          <div>
            <label htmlFor="map-provider" className="ledger-label">
              Identity Provider {editingMapping ? '(Read-Only)' : ''}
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
              <option value="generic_oidc">Generic OIDC SSO</option>
              <option value="standalone_local">Standalone Local (No IdP)</option>
            </select>
          </div>

          <div>
            <label htmlFor="map-group-id" className="ledger-label">
              IdP Group Object ID / Email {editingMapping ? '(Read-Only)' : ''}
            </label>
            <input
              id="map-group-id"
              data-testid="map-group-id"
              type="text"
              list="identity-discovered-groups-list"
              required
              disabled={Boolean(editingMapping)}
              placeholder="e.g. ai-sre@company.example.com or Entra group UUID"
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
              className="ledger-input font-mono-tabular"
            />
          </div>

          <div>
            <label htmlFor="map-group-name" className="ledger-label">
              IdP Group Display Label
            </label>
            <input
              id="map-group-name"
              data-testid="map-group-name"
              type="text"
              required
              placeholder="e.g. SG-AI-Platform-SRE"
              value={mapGroupName}
              onChange={(e) => setMapGroupName(e.target.value)}
              className="ledger-input"
            />
          </div>

          <div>
            <label htmlFor="map-bu" className="ledger-label">
              Target Business Unit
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
              Target Team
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

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="map-role" className="ledger-label">
                Assigned Role
              </label>
              <select
                id="map-role"
                value={mapRole}
                onChange={(e) => setMapRole(e.target.value as UserRole)}
                className="ledger-input"
              >
                <option value="developer">Developer</option>
                <option value="team_manager">Team Manager</option>
                <option value="bu_admin">BU Admin</option>
                <option value="org_admin">Org Admin</option>
                <option value="finops_viewer">FinOps Viewer</option>
              </select>
            </div>
            <div>
              <label htmlFor="map-priority" className="ledger-label">
                Match Priority
              </label>
              <input
                id="map-priority"
                type="number"
                min="1"
                max="1000"
                value={mapPriority}
                onChange={(e) => setMapPriority(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Lower numbers evaluate first.</p>
            </div>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Dry-Run Directory Sync Per-User Diff Drawer */}
      <SlideOverDrawer
        open={dryRunDrawerOpen && Boolean(lastSyncResult?.dryRun)}
        onClose={() => setDryRunDrawerOpen(false)}
        title="Dry-Run Sync Preview (Planned User Diff)"
        subtitle={
          lastSyncResult
            ? `${lastSyncResult.sourceName ?? formatIdpProviderLabel(lastSyncResult.provider)} · ${formatSyncModeLabel(lastSyncResult.syncMode)} · No database or gateway writes performed`
            : undefined
        }
        testId="dryrun-sync-drawer"
        widthClass="max-w-2xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setDryRunDrawerOpen(false)}
              className="ledger-btn-secondary"
            >
              Close
            </button>
            {canManageIdentity ? (
              <button
                type="button"
                id="btn-apply-sync-from-dryrun"
                data-testid="btn-apply-sync-from-dryrun"
                disabled={Boolean(syncingSourceId)}
                onClick={() => {
                  const targetSrc = lastSyncResult?.sourceId ?? activeSyncTargetSourceId;
                  setDryRunDrawerOpen(false);
                  void handleRunSync(false, targetSrc ?? undefined);
                }}
                className="ledger-btn-primary"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${syncingSourceId ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
                {syncingSourceId ? 'Syncing…' : 'Apply Live Directory Sync'}
              </button>
            ) : null}
          </>
        }
      >
        {lastSyncResult ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10px] font-semibold text-muted uppercase">
                  Creates
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-positive">
                  {lastSyncResult.plannedCreates ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10px] font-semibold text-muted uppercase">
                  Updates
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-plot">
                  {lastSyncResult.plannedUpdates ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10px] font-semibold text-muted uppercase">
                  Offboards
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-blocked">
                  {lastSyncResult.plannedOffboards ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10px] font-semibold text-muted uppercase">
                  Unlinks
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-alert">
                  {lastSyncResult.secondaryIdentitiesUnlinked ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10px] font-semibold text-muted uppercase">
                  Conflicts
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-alert">
                  {lastSyncResult.conflictsFlagged ?? 0}
                </p>
              </div>
            </div>

            {lastSyncResult.offboardSkippedReason ? (
              <div className="rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-3.5 py-2.5 text-xs text-status-alert">
                <strong className="font-semibold">Offboarding guard:</strong>{' '}
                {lastSyncResult.offboardSkippedReason}
              </div>
            ) : null}

            {lastSyncResult.warning ? (
              <div className="rounded-lg border border-status-alert-border bg-status-alert-bg/45 px-3.5 py-2.5 text-xs text-ink">
                {lastSyncResult.warning}
              </div>
            ) : null}

            {(lastSyncResult.plannedActions?.length ?? 0) === 0 ? (
              <div
                data-testid="dryrun-planned-actions-empty"
                className="rounded-lg border border-line bg-paper px-4 py-8 text-center text-xs text-mid"
              >
                Directory is already in sync — zero user changes planned.
              </div>
            ) : (
              <div className="overflow-hidden rounded-lg border border-line">
                <div className="overflow-x-auto">
                  <table
                    data-testid="dryrun-planned-actions-table"
                    className="w-full min-w-[600px] border-collapse text-left text-xs"
                  >
                    <thead>
                      <tr>
                        <th className="ledger-th">User Email</th>
                        <th className="ledger-th">Action</th>
                        <th className="ledger-th">Team</th>
                        <th className="ledger-th">Role</th>
                        <th className="ledger-th">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {(lastSyncResult.plannedActions ?? []).map((act, idx) => {
                        const badge = formatPlannedActionTag(act.action);
                        const fromTeamLabel = act.fromTeam
                          ? (teamLookupById.get(act.fromTeam)?.name ?? act.fromTeam)
                          : '—';
                        const toTeamLabel = act.toTeam
                          ? (teamLookupById.get(act.toTeam)?.name ?? act.toTeam)
                          : '—';
                        const teamDisplay =
                          fromTeamLabel === toTeamLabel
                            ? toTeamLabel
                            : `${fromTeamLabel} → ${toTeamLabel}`;
                        const fromRoleLabel = act.fromRole ? formatRoleLabel(act.fromRole) : '—';
                        const toRoleLabel = act.toRole ? formatRoleLabel(act.toRole) : '—';
                        const roleDisplay =
                          fromRoleLabel === toRoleLabel
                            ? toRoleLabel
                            : `${fromRoleLabel} → ${toRoleLabel}`;

                        return (
                          <tr
                            key={`${act.email}-${act.action}-${idx}`}
                            className="hover:bg-surface-hover"
                          >
                            <td className="px-3 py-2.5">
                              <p className="font-mono-tabular text-[11.5px] font-medium text-ink">
                                {act.email}
                              </p>
                              {act.sourceName ? (
                                <p className="text-[10.5px] text-muted">{act.sourceName}</p>
                              ) : null}
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <StatusTag label={badge.label} tone={badge.tone} mono />
                            </td>
                            <td className="px-3 py-2.5 text-mid">{teamDisplay}</td>
                            <td className="px-3 py-2.5 text-mid whitespace-nowrap">
                              {roleDisplay}
                            </td>
                            <td className="px-3 py-2.5 font-mono-tabular text-[10.5px] text-muted">
                              {act.reason}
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

      {/* Explicit Offboard & Key Revocation Confirmation Modal */}
      {confirmOffboardUser ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm offboard user"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
          onClick={() => setConfirmOffboardUser(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-line bg-card p-5 shadow-[var(--shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[15.5px] font-semibold text-ink">
              Offboard {confirmOffboardUser.displayName}?
            </h3>
            <p className="mt-1.5 text-[13px] leading-relaxed text-mid">
              This immediately sets{' '}
              <code className="font-mono-tabular text-ink">{confirmOffboardUser.email}</code> to{' '}
              <strong>offboarded</strong>, revokes all active virtual keys (
              {confirmOffboardUser.activeKeyCount}) and enrolled devices, and blocks future requests
              across all gateway nodes.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmOffboardUser(null)}
                className="ledger-btn-secondary"
                disabled={busyUserId === confirmOffboardUser.userId}
              >
                Cancel
              </button>
              <button
                type="button"
                id="identity-confirm-offboard-btn"
                data-testid="identity-confirm-offboard-btn"
                onClick={() => void handleInstantOffboard(confirmOffboardUser)}
                className="ledger-btn-danger"
                disabled={busyUserId === confirmOffboardUser.userId}
              >
                {busyUserId === confirmOffboardUser.userId
                  ? 'Offboarding…'
                  : 'Offboard & Revoke Keys'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
