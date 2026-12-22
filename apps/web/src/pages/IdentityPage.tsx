import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountLinkingPolicy,
  CrossSourceOffboardPolicy,
  DiscoveredIdpGroup,
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpLiveTestStatus,
  IdpOverallStatus,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSourceConfig,
  IdpSourceStatusItem,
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
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Building2,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cloud,
  Copy,
  Database,
  Globe,
  Info,
  KeyRound,
  Link2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  createIdpMapping,
  createIdpSource,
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
  rotateIdpSourceScimToken,
  runIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpConfig,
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
import { IdpLiveTestChecklist } from '../components/identity/IdpLiveTestChecklist';
import { IdpSetupWizard } from '../components/identity/IdpSetupWizard';
import type { IdpWizardLaunchMode } from '../components/identity/IdpStatusHeroCard';
import { PartnerFederationTab } from '../components/identity/PartnerFederationTab';
import { UserIdentitiesDrawer } from '../components/identity/UserIdentitiesDrawer';
import { cn } from '../utils/cn';
import {
  formatAuthModeLabel,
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

function formatSourceProviderLabel(provider: IdpProvider): string {
  if (provider === 'saml_sso') return 'SAML 2.0 Enterprise SSO';
  return formatIdpProviderLabel(provider);
}

function providerTagTone(provider: IdpProvider): 'healthy' | 'cobalt' | 'neutral' {
  if (provider === 'gcp_cloud_identity') return 'healthy';
  if (provider === 'entra_id' || provider === 'generic_oidc' || provider === 'saml_sso') {
    return 'cobalt';
  }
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
    case 'saml_sso':
      return 'SAML 2.0';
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

function formatGrammaticalPlurals(text: string): string {
  return text.replace(
    /\b(\d[\d,]*)\s+([A-Za-z][A-Za-z0-9 -]*?)\(s\)/g,
    (_match, rawCount: string, phrase: string) => {
      const numeric = Number(rawCount.replace(/,/g, ''));
      const suffix = numeric === 1 ? '' : 's';
      return `${rawCount} ${phrase}${suffix}`;
    },
  );
}

function overallStatusBadgeSpec(overallStatus: IdpOverallStatus): {
  label: string;
  tone: 'healthy' | 'alert' | 'neutral' | 'cobalt';
  dotClass: string;
} {
  switch (overallStatus) {
    case 'connected':
      return { label: 'Connected', tone: 'healthy', dotClass: 'bg-positive' };
    case 'action_required':
      return { label: 'Action Required', tone: 'alert', dotClass: 'bg-status-alert' };
    case 'local_mode':
      return { label: 'Local Mode', tone: 'neutral', dotClass: 'bg-muted' };
    case 'not_configured':
      return { label: 'Not Configured', tone: 'neutral', dotClass: 'bg-muted' };
  }
}

function formatDirectorySyncShortMode(mode: string | null | undefined): string {
  switch (mode) {
    case 'directory_api_live':
      return 'Live API';
    case 'jit_claims_only':
      return 'JIT Claims';
    case 'standalone_local':
      return 'Local';
    default:
      return 'Not synced yet';
  }
}

function formatAccountLinkingLabel(policy: AccountLinkingPolicy): string {
  switch (policy) {
    case 'verified_email':
      return 'Verified Email (Unified Cap)';
    case 'strict_per_source':
      return 'Strict Per-Source';
  }
}

function formatConflictPolicyLabel(policy: MultiIdpConflictPolicy): string {
  switch (policy) {
    case 'source_priority':
      return 'Source Priority';
    case 'highest_privilege':
      return 'Highest Privilege';
    case 'manual_review':
      return 'Manual Review';
  }
}

function formatCrossSourceOffboardLabel(policy: CrossSourceOffboardPolicy): string {
  switch (policy) {
    case 'primary_authoritative':
      return 'Primary Authoritative';
    case 'all_sources_absent':
      return 'All Sources Absent';
  }
}

function formatLiveTestStatusShort(testStatus: IdpLiveTestStatus | null): {
  label: string;
  className: string;
} {
  switch (testStatus) {
    case 'passed':
      return { label: 'Passed', className: 'text-positive' };
    case 'warning':
      return { label: 'Warnings', className: 'text-status-alert' };
    case 'failed':
      return { label: 'Failed', className: 'text-status-blocked' };
    default:
      return { label: 'Not tested', className: 'text-muted' };
  }
}

function renderProviderIcon(provider: IdpProvider) {
  switch (provider) {
    case 'gcp_cloud_identity':
      return <Cloud className="h-4 w-4 text-plot" strokeWidth={1.75} />;
    case 'entra_id':
      return <Building2 className="h-4 w-4 text-plot" strokeWidth={1.75} />;
    case 'generic_oidc':
      return <Globe className="h-4 w-4 text-plot" strokeWidth={1.75} />;
    case 'saml_sso':
      return <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.75} />;
    case 'standalone_local':
    case 'self_serve':
      return <Database className="h-4 w-4 text-mid" strokeWidth={1.75} />;
  }
}

function deriveReadOnlyEndpoint(
  source: IdpSourceConfig,
  item: IdpSourceStatusItem | undefined,
): string {
  if (item?.tenantOrDomain) return item.tenantOrDomain;
  switch (source.provider) {
    case 'gcp_cloud_identity':
      return source.gcpDomain.trim() || source.gcpCustomerId.trim() || 'Google Workspace';
    case 'entra_id':
      return source.entraTenantId.trim() || source.entraIssuerUrl.trim() || 'Not configured';
    case 'generic_oidc':
      return source.oidcIssuerUrl.trim() || 'Not configured';
    case 'saml_sso':
      return source.samlEntityId?.trim() || source.samlSsoUrl?.trim() || 'Not configured';
    case 'standalone_local':
    case 'self_serve':
      return 'Local Control Plane DB';
  }
}

const WORKSPACE_USER_READER_REGEX =
  /admin\.directory\.user\.readonly|user management reader|suspended-user lookup unavailable\s*\(http 403\)/i;

const SCIM_UNREACHABLE_TEXT =
  'Outside identity providers cannot reach this site yet, but an administrator can turn on SCIM access in the deployment settings.';

interface IdentityPageProps {
  onOpenPeople?: () => void;
  onOpenOnboarding?: () => void;
  userRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
  onIdpStatusChange?: (status: IdpStatusSummary) => void;
  openWizardNonce?: number;
}

export function IdentityPage({
  onOpenPeople,
  onOpenOnboarding,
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

  // Hero card inline UI state (copy feedback, remove confirm, Workspace reader tip)
  const [heroCopiedKey, setHeroCopiedKey] = useState<string | null>(null);
  const [confirmRemoveSourceId, setConfirmRemoveSourceId] = useState<string | null>(null);
  const [dismissedWorkspaceReaderTip, setDismissedWorkspaceReaderTip] = useState(false);
  const heroCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (heroCopyTimerRef.current !== null) {
        window.clearTimeout(heroCopyTimerRef.current);
      }
    };
  }, []);

  function handleHeroCopy(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setHeroCopiedKey(key);
    if (heroCopyTimerRef.current !== null) {
      window.clearTimeout(heroCopyTimerRef.current);
    }
    heroCopyTimerRef.current = window.setTimeout(() => {
      setHeroCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }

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

  // Role & Lifecycle Management Mode + Auto-Sync / Auth Transition state
  const [savingRoleMode, setSavingRoleMode] = useState(false);
  const [syncIntervalInput, setSyncIntervalInput] = useState('15');
  const [autoOffboardInput, setAutoOffboardInput] = useState(true);
  const [savingAutoSync, setSavingAutoSync] = useState(false);
  const [confirmRetireLocalOpen, setConfirmRetireLocalOpen] = useState(false);
  const [updatingAuthTransition, setUpdatingAuthTransition] = useState(false);

  // Quick Add / Edit IdP Source Drawer (unblocked in local_pilot/self_serve + roleManagementMode)
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<IdpSourceConfig | null>(null);
  const [srcName, setSrcName] = useState('');
  const [srcProvider, setSrcProvider] = useState<IdpProvider>('entra_id');
  const [srcRoleMode, setSrcRoleMode] = useState<IdpRoleManagementMode>('platform_managed');
  const [srcIsPrimary, setSrcIsPrimary] = useState(true);
  const [srcPriority, setSrcPriority] = useState('10');
  const [srcAllowedDomains, setSrcAllowedDomains] = useState('');
  const [srcEntraTenantId, setSrcEntraTenantId] = useState('');
  const [srcEntraClientId, setSrcEntraClientId] = useState('');
  const [srcEntraIssuerUrl, setSrcEntraIssuerUrl] = useState('');
  const [srcGcpDomain, setSrcGcpDomain] = useState('');
  const [srcGcpCustomerId, setSrcGcpCustomerId] = useState('');
  const [srcGcpClientId, setSrcGcpClientId] = useState('');
  const [srcOidcIssuerUrl, setSrcOidcIssuerUrl] = useState('');
  const [srcOidcClientId, setSrcOidcClientId] = useState('');
  const [srcOidcGroupsClaim, setSrcOidcGroupsClaim] = useState('groups');
  const [srcSamlEntityId, setSrcSamlEntityId] = useState('');
  const [srcSamlSsoUrl, setSrcSamlSsoUrl] = useState('');
  const [srcSamlCertificatePem, setSrcSamlCertificatePem] = useState('');
  const [srcClientSecretRef, setSrcClientSecretRef] = useState('');
  const [srcScimEnabled, setSrcScimEnabled] = useState(false);
  const [srcSyncInterval, setSrcSyncInterval] = useState('15');
  const [srcAutoOffboard, setSrcAutoOffboard] = useState(true);
  const [savingSourceDrawer, setSavingSourceDrawer] = useState(false);
  const [sourceDrawerError, setSourceDrawerError] = useState<string | null>(null);

  // Per-source SCIM 2.0 Push Provisioning state
  const [scimBusySourceId, setScimBusySourceId] = useState<string | null>(null);
  const [revealedScimTokens, setRevealedScimTokens] = useState<Record<string, string>>({});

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

  // The address an outside provider can really reach. The browser's own address may sit behind
  // Google sign-in, so it must never be offered as the SCIM address.
  const scimBaseUrl = capabilities?.scimBaseUrl ?? null;
  const canAddSaml = capabilities?.iapProtected !== true;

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
        setSyncIntervalInput(
          String(
            statusRes.syncIntervalMinutes ??
              statusRes.directorySync.syncIntervalMinutes ??
              cfg.syncIntervalMinutes ??
              15,
          ),
        );
        setAutoOffboardInput(
          statusRes.autoOffboardEnabled ??
            statusRes.directorySync.autoOffboardEnabled ??
            cfg.autoOffboardEnabled,
        );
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

  const statusBySourceId = useMemo(
    () => new Map((status?.sources ?? []).map((item) => [item.sourceId, item])),
    [status?.sources],
  );

  const sortedSources = useMemo(
    () =>
      [...sources].sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.name.localeCompare(b.name);
      }),
    [sources],
  );

  const hasExternalEnabledSource = useMemo(
    () => sources.some((s) => s.enabled && !isStandaloneProvider(s.provider)),
    [sources],
  );

  const activeInlineSource = useMemo(() => {
    const targetId = testingSourceId ?? inlineTestResult?.sourceId ?? null;
    if (!targetId) return null;
    return sources.find((s) => s.sourceId === targetId) ?? null;
  }, [testingSourceId, inlineTestResult, sources]);

  const showWorkspaceUserReaderTip = useMemo(() => {
    if (dismissedWorkspaceReaderTip) return false;
    const candidates: Array<string | null | undefined> = [
      status?.statusDetail,
      status?.remediation,
      status?.directorySync.lastOffboardSkippedReason,
      lastSyncResult?.warning,
      lastSyncResult?.actionRequired,
      lastSyncResult?.offboardSkippedReason,
      discoverResult?.warning,
      discoverResult?.actionRequired,
      config ? JSON.stringify(config) : null,
    ];
    return candidates.some(
      (text) => typeof text === 'string' && WORKSPACE_USER_READER_REGEX.test(text),
    );
  }, [dismissedWorkspaceReaderTip, status, lastSyncResult, discoverResult, config]);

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

  // Role & Lifecycle Management Mode + Auto-Sync / Auth Transition Handlers
  const activeRoleManagementMode: IdpRoleManagementMode =
    status?.roleManagementMode ??
    config?.roleManagementMode ??
    primarySource?.roleManagementMode ??
    'platform_managed';

  async function handleChangeRoleManagementMode(nextMode: IdpRoleManagementMode) {
    if (!canManageIdentity || savingRoleMode || nextMode === activeRoleManagementMode) return;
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
            ? 'Switched to Platform-Managed Roles'
            : 'Switched to IdP Group-Mapped Roles',
        description:
          nextMode === 'platform_managed'
            ? 'IdP now syncs user directory & automatic offboarding while admins manage roles in this platform.'
            : 'IdP security group mapping rules now govern role and team assignment on sync and login.',
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to update role management mode',
        description: err instanceof Error ? err.message : 'Unable to save role management mode',
      });
    } finally {
      setSavingRoleMode(false);
    }
  }

  async function handleSaveAutoSyncSettings(
    nextIntervalRaw?: string,
    nextAutoOffboard?: boolean,
  ) {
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
        title: 'Automatic sync & offboarding updated',
        description: `Directory sync every ${intervalVal}m · Automatic offboarding ${offboardVal ? 'enabled' : 'paused'}.`,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to update sync schedule',
        description: err instanceof Error ? err.message : 'Unable to save auto-sync settings',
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
        title: retire ? 'Local password login retired (IdP-Enforced)' : 'Hybrid login re-enabled',
        description: retire
          ? 'Sign-in now requires enterprise SSO exclusively.'
          : 'Both SSO and local password authentication are active during transition.',
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: retire ? 'Unable to retire local password' : 'Unable to re-enable hybrid mode',
        description: err instanceof Error ? err.message : 'Auth transition update failed',
      });
    } finally {
      setUpdatingAuthTransition(false);
    }
  }

  function openSourceConfigDrawer(source?: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setSourceDrawerError(null);
    if (source) {
      setEditingSource(source);
      setSrcName(source.name);
      setSrcProvider(
        isStandaloneProvider(source.provider) ? 'standalone_local' : source.provider,
      );
      setSrcRoleMode(source.roleManagementMode ?? activeRoleManagementMode);
      setSrcIsPrimary(source.isPrimary);
      setSrcPriority(String(source.priority));
      setSrcAllowedDomains((source.allowedDomains ?? []).join(', '));
      setSrcEntraTenantId(source.entraTenantId ?? '');
      setSrcEntraClientId(source.entraClientId ?? '');
      setSrcEntraIssuerUrl(source.entraIssuerUrl ?? '');
      setSrcGcpDomain(source.gcpDomain ?? '');
      setSrcGcpCustomerId(source.gcpCustomerId ?? '');
      setSrcGcpClientId(source.gcpClientId ?? '');
      setSrcOidcIssuerUrl(source.oidcIssuerUrl ?? '');
      setSrcOidcClientId(source.oidcClientId ?? '');
      setSrcOidcGroupsClaim(source.oidcGroupsClaim || 'groups');
      setSrcSamlEntityId(source.samlEntityId ?? '');
      setSrcSamlSsoUrl(source.samlSsoUrl ?? '');
      setSrcSamlCertificatePem(source.samlCertificatePem ?? '');
      setSrcClientSecretRef(source.clientSecretRef ?? '');
      setSrcScimEnabled(Boolean(source.scimEnabled));
      setSrcSyncInterval(String(source.syncIntervalMinutes ?? 15));
      setSrcAutoOffboard(Boolean(source.autoOffboardEnabled));
    } else {
      const onlyLocalExists =
        sources.length === 0 || sources.every((s) => isStandaloneProvider(s.provider));
      setEditingSource(null);
      setSrcProvider('entra_id');
      setSrcName('Microsoft Entra ID');
      setSrcRoleMode('platform_managed');
      setSrcIsPrimary(onlyLocalExists);
      const maxPrio = sources.reduce((acc, s) => Math.max(acc, s.priority), 10);
      setSrcPriority(onlyLocalExists ? '10' : String(Math.min(1000, maxPrio + 10)));
      setSrcAllowedDomains('');
      setSrcEntraTenantId('');
      setSrcEntraClientId('');
      setSrcEntraIssuerUrl('');
      setSrcGcpDomain('');
      setSrcGcpCustomerId('');
      setSrcGcpClientId('');
      setSrcOidcIssuerUrl('');
      setSrcOidcClientId('');
      setSrcOidcGroupsClaim('groups');
      setSrcSamlEntityId('');
      setSrcSamlSsoUrl('');
      setSrcSamlCertificatePem('');
      setSrcClientSecretRef('');
      setSrcScimEnabled(false);
      setSrcSyncInterval('15');
      setSrcAutoOffboard(true);
    }
    setSourceDrawerOpen(true);
  }

  async function handleToggleSourceScim(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    const nextEnabled = !source.scimEnabled;
    setScimBusySourceId(source.sourceId);
    try {
      await updateIdpSource(source.sourceId, { scimEnabled: nextEnabled });
      pushToast({
        variant: 'success',
        title: `SCIM 2.0 ${nextEnabled ? 'enabled' : 'disabled'} for ${source.name}`,
        description: !nextEnabled
          ? 'Incoming SCIM 2.0 requests for this source will be rejected.'
          : scimBaseUrl
            ? 'Generate a SCIM token next, then add it to your identity provider.'
            : SCIM_UNREACHABLE_TEXT,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Failed to update SCIM setting',
        description: err instanceof Error ? err.message : 'Unable to update SCIM toggle',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  async function handleRotateSourceScimToken(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setScimBusySourceId(source.sourceId);
    try {
      const res = await rotateIdpSourceScimToken(source.sourceId);
      setRevealedScimTokens((prev) => ({ ...prev, [source.sourceId]: res.token }));
      pushToast({
        variant: 'success',
        title: `SCIM bearer token generated for ${source.name}`,
        description: 'Copy the one-time token now — it will not be displayed again after dismissal.',
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'SCIM token rotation failed',
        description: err instanceof Error ? err.message : 'Unable to generate SCIM token',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  async function handleSaveSourceDrawer(e: React.FormEvent) {
    e.preventDefault();
    if (!canManageIdentity) return;
    setSourceDrawerError(null);
    const trimmedName = srcName.trim();
    if (trimmedName.length < 2) {
      setSourceDrawerError('Enter a source display name (min 2 characters).');
      return;
    }
    const domains = srcAllowedDomains
      .split(/[,\s]+/)
      .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
      .filter(Boolean);
    const numericPriority = Math.max(1, Math.min(1000, Math.round(Number(srcPriority) || 10)));
    const numericInterval = Math.max(5, Math.min(1440, Math.round(Number(srcSyncInterval) || 15)));
    const entraIssuer =
      srcEntraIssuerUrl.trim() ||
      (srcEntraTenantId.trim()
        ? `https://login.microsoftonline.com/${encodeURIComponent(srcEntraTenantId.trim())}/v2.0`
        : '');

    const sharedFields = {
      name: trimmedName,
      provider: srcProvider,
      isPrimary: srcIsPrimary,
      priority: numericPriority,
      allowedDomains: domains,
      roleManagementMode: srcRoleMode,
      syncIntervalMinutes: numericInterval,
      autoOffboardEnabled: srcAutoOffboard,
      ...(!isStandaloneProvider(srcProvider)
        ? {
            clientSecretRef: srcClientSecretRef.trim() || null,
            scimEnabled: srcScimEnabled,
          }
        : {}),
      ...(srcProvider === 'entra_id'
        ? {
            entraTenantId: srcEntraTenantId.trim(),
            entraClientId: srcEntraClientId.trim(),
            entraIssuerUrl: entraIssuer,
          }
        : {}),
      ...(srcProvider === 'gcp_cloud_identity'
        ? {
            gcpDomain: srcGcpDomain.trim(),
            gcpCustomerId: srcGcpCustomerId.trim(),
            gcpClientId: srcGcpClientId.trim(),
          }
        : {}),
      ...(srcProvider === 'generic_oidc'
        ? {
            oidcIssuerUrl: srcOidcIssuerUrl.trim(),
            oidcClientId: srcOidcClientId.trim(),
            oidcGroupsClaim: srcOidcGroupsClaim.trim() || 'groups',
          }
        : {}),
      ...(srcProvider === 'saml_sso'
        ? {
            samlEntityId: srcSamlEntityId.trim() || null,
            samlSsoUrl: srcSamlSsoUrl.trim() || null,
            samlCertificatePem: srcSamlCertificatePem.trim() || null,
          }
        : {}),
    };

    setSavingSourceDrawer(true);
    try {
      if (editingSource) {
        await updateIdpSource(editingSource.sourceId, sharedFields);
        if (srcIsPrimary) {
          await updateIdpConfig({
            activeProvider: srcProvider,
            roleManagementMode: srcRoleMode,
            syncIntervalMinutes: numericInterval,
            autoOffboardEnabled: srcAutoOffboard,
            ...(srcProvider === 'entra_id'
              ? {
                  entraTenantId: srcEntraTenantId.trim(),
                  entraClientId: srcEntraClientId.trim(),
                  entraIssuerUrl: entraIssuer,
                }
              : {}),
            ...(srcProvider === 'gcp_cloud_identity'
              ? {
                  gcpDomain: srcGcpDomain.trim(),
                  gcpCustomerId: srcGcpCustomerId.trim(),
                  gcpClientId: srcGcpClientId.trim(),
                }
              : {}),
            ...(srcProvider === 'generic_oidc'
              ? {
                  oidcIssuerUrl: srcOidcIssuerUrl.trim(),
                  oidcClientId: srcOidcClientId.trim(),
                  oidcGroupsClaim: srcOidcGroupsClaim.trim() || 'groups',
                }
              : {}),
            ...(srcProvider === 'saml_sso'
              ? {
                  samlEntityId: srcSamlEntityId.trim() || null,
                  samlSsoUrl: srcSamlSsoUrl.trim() || null,
                  samlCertificatePem: srcSamlCertificatePem.trim() || null,
                }
              : {}),
          });
        }
        pushToast({
          variant: 'success',
          title: `Updated "${trimmedName}"`,
          description: `${formatSourceProviderLabel(srcProvider)} saved with ${srcRoleMode === 'platform_managed' ? 'Platform-Managed' : 'IdP Group-Mapped'} roles.`,
        });
      } else {
        await createIdpSource({
          ...sharedFields,
          enabled: true,
        });
        if (srcIsPrimary) {
          await updateIdpConfig({
            activeProvider: srcProvider,
            roleManagementMode: srcRoleMode,
            syncIntervalMinutes: numericInterval,
            autoOffboardEnabled: srcAutoOffboard,
            ...(srcProvider === 'entra_id'
              ? {
                  entraTenantId: srcEntraTenantId.trim(),
                  entraClientId: srcEntraClientId.trim(),
                  entraIssuerUrl: entraIssuer,
                }
              : {}),
            ...(srcProvider === 'gcp_cloud_identity'
              ? {
                  gcpDomain: srcGcpDomain.trim(),
                  gcpCustomerId: srcGcpCustomerId.trim(),
                  gcpClientId: srcGcpClientId.trim(),
                }
              : {}),
            ...(srcProvider === 'generic_oidc'
              ? {
                  oidcIssuerUrl: srcOidcIssuerUrl.trim(),
                  oidcClientId: srcOidcClientId.trim(),
                  oidcGroupsClaim: srcOidcGroupsClaim.trim() || 'groups',
                }
              : {}),
            ...(srcProvider === 'saml_sso'
              ? {
                  samlEntityId: srcSamlEntityId.trim() || null,
                  samlSsoUrl: srcSamlSsoUrl.trim() || null,
                  samlCertificatePem: srcSamlCertificatePem.trim() || null,
                }
              : {}),
          });
        }
        pushToast({
          variant: 'success',
          title: `Connected "${trimmedName}"`,
          description: `${formatSourceProviderLabel(srcProvider)} added without redeployment.`,
        });
      }
      setSourceDrawerOpen(false);
      await loadData(true);
    } catch (err) {
      setSourceDrawerError(
        err instanceof Error ? err.message : 'Unable to save identity provider source',
      );
    } finally {
      setSavingSourceDrawer(false);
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
  const isPlatformManagedMode = activeRoleManagementMode === 'platform_managed';
  const hasExternalIdpSource =
    sources.some((s) => s.enabled && !isStandaloneProvider(s.provider)) ||
    !isStandaloneProvider(status.activeProvider);
  const offboardedByIdpCount =
    status.offboardedByIdpCount ?? status.directorySync.offboardedUsersCount;
  const circuitBreakerWarning =
    status.directorySync.lastOffboardSkippedReason ??
    lastSyncResult?.offboardSkippedReason ??
    null;
  const isIdpEnforcedStage =
    status.bootstrapAdminRetired || status.authMode === 'gcp_identity';
  const isHybridStage = !isIdpEnforcedStage && (status.ssoReady || hasExternalIdpSource);
  const isStandaloneStage = !isIdpEnforcedStage && !isHybridStage;
  const autoSyncIntervalDirty =
    Number(syncIntervalInput) !==
    (status.syncIntervalMinutes ??
      status.directorySync.syncIntervalMinutes ??
      config?.syncIntervalMinutes ??
      15);

  const overallBadge = overallStatusBadgeSpec(status.overallStatus);
  const isNotConfigured = status.overallStatus === 'not_configured';
  const needsAttention =
    status.overallStatus === 'action_required' || status.overallStatus === 'not_configured';
  const isIapEnforced = status.authMode === 'gcp_identity' && !status.adminSsoVerified;
  const isPendingOidcVerification = status.authMode === 'oidc_sso' && !status.adminSsoVerified;
  const authStatusTooltip = status.adminSsoVerified
    ? status.lastVerifiedAdminSsoEmail
      ? `Verified by ${status.lastVerifiedAdminSsoEmail}`
      : undefined
    : isIapEnforced
      ? 'Cloud Run Built-in IAP verifies corporate Google sign-in before requests reach the Control Plane'
      : undefined;
  const formattedHeadline = formatGrammaticalPlurals(status.statusHeadline);
  const formattedDetail = formatGrammaticalPlurals(status.statusDetail);
  const formattedRemediation = status.remediation
    ? formatGrammaticalPlurals(status.remediation)
    : null;
  const showInlineChecklist = Boolean(testingSourceId || inlineTestResult);
  const workspaceReaderSaEmail =
    status.controlPlaneServiceAccountEmail ||
    discoverResult?.controlPlaneServiceAccountEmail ||
    null;

  function handlePrimaryAddSourceClick() {
    if (isNotConfigured && primarySource) {
      handleLaunchWizard({ type: 'edit', source: primarySource, initialStep: 1 });
      return;
    }
    handleLaunchWizard({ type: 'add' });
  }

  function handleFixInWizard() {
    const failingItem = status?.sources.find(
      (item) =>
        item.overallStatus === 'not_configured' || item.overallStatus === 'action_required',
    );
    const targetSource =
      (failingItem ? sources.find((s) => s.sourceId === failingItem.sourceId) : null) ??
      primarySource;

    if (!targetSource) {
      handleLaunchWizard({ type: 'add' });
      return;
    }
    const targetStatus = statusBySourceId.get(targetSource.sourceId);
    const initialStep: 1 | 2 | 3 =
      targetStatus?.overallStatus === 'not_configured' ? 2 : 3;
    handleLaunchWizard({ type: 'edit', source: targetSource, initialStep });
  }

  return (
    <div className="space-y-6" data-testid="identity-page">
      {/* 1. Status-First Multi-IdP Hero Card (deduplicated CTAs & single-source sync) */}
      <section
        data-testid="idp-status-hero-card"
        className="overflow-hidden rounded-xl border border-line bg-card shadow-2xs"
      >
        {/* Hero Header Bar */}
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={`h-2 w-2 rounded-full ${overallBadge.dotClass}`}
                />
                <StatusTag label={overallBadge.label} tone={overallBadge.tone} />
              </span>
              <h2 className="text-[15px] font-semibold tracking-tight text-ink">
                {formattedHeadline}
              </h2>
            </div>
            <p className="text-xs leading-relaxed text-mid">{formattedDetail}</p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {canManageIdentity ? (
              <>
                {onOpenOnboarding ? (
                  <button
                    type="button"
                    id="btn-identity-setup-wizard"
                    data-testid="btn-identity-setup-wizard"
                    onClick={onOpenOnboarding}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} aria-hidden="true" />
                    Setup Wizard
                  </button>
                ) : null}
                {hasExternalEnabledSource ? (
                  <button
                    type="button"
                    id="btn-hero-sync-all"
                    data-testid="btn-hero-sync-all"
                    disabled={Boolean(syncingSourceId)}
                    onClick={() => void handleRunSync(false)}
                    className="ledger-btn-secondary"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${syncingSourceId === 'all' ? 'animate-spin' : ''}`}
                      strokeWidth={1.75}
                    />
                    {syncingSourceId === 'all'
                      ? 'Syncing…'
                      : sources.length > 1
                        ? 'Sync All'
                        : 'Sync Now'}
                  </button>
                ) : null}
                {canAddSaml ? (
                  <button
                    type="button"
                    id="btn-hero-connect-saml"
                    data-testid="btn-hero-connect-saml"
                    onClick={() => {
                      openSourceConfigDrawer(undefined);
                      setSrcProvider('saml_sso');
                      setSrcName('SAML 2.0 Enterprise SSO');
                    }}
                    className="ledger-btn-secondary"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                    Add SAML 2.0
                  </button>
                ) : null}
                <button
                  type="button"
                  id="btn-hero-connect-idp"
                  data-testid="btn-hero-connect-idp"
                  onClick={handlePrimaryAddSourceClick}
                  className="ledger-btn-primary"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Add Identity Source
                </button>
              </>
            ) : (
              <StatusTag label="MANAGED BY ORG ADMINS" tone="neutral" mono />
            )}
          </div>
        </div>

        {/* 4-Column Connected Profile KPI Strip */}
        <div className="grid grid-cols-1 divide-y divide-line border-b border-line bg-paper/70 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          <div className="px-5 py-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
              Sign-In &amp; Auth
            </p>
            <p className="mt-1 text-[13.5px] font-semibold text-ink">
              {formatAuthModeLabel(status.authMode)}
            </p>
            <p
              className="mt-0.5 flex items-center gap-1 text-[11.5px] text-mid"
              title={authStatusTooltip}
            >
              {status.adminSsoVerified ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-positive" strokeWidth={2} />
                  <span>Admin SSO Verified</span>
                </>
              ) : isIapEnforced ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-positive" strokeWidth={2} />
                  <span>IAP-Enforced</span>
                </>
              ) : isPendingOidcVerification ? (
                <span className="text-muted">Pending Verification</span>
              ) : (
                <span className="text-muted">Local Session Auth</span>
              )}
            </p>
          </div>

          <div className="border-t border-line px-5 py-3.5 sm:border-t-0 sm:border-l lg:border-l-0">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
              Directory Sync
            </p>
            <p className="mt-1 text-[13.5px] font-semibold text-ink">
              {formatDirectorySyncShortMode(status.directorySync.mode)}
            </p>
            <p
              className="mt-0.5 font-mono-tabular text-[11.5px] text-muted"
              title={formatDateTime(status.directorySync.lastSyncAt)}
            >
              Last sync {formatRelativeTime(status.directorySync.lastSyncAt)}
            </p>
          </div>

          <div className="border-t border-line px-5 py-3.5 lg:border-t-0">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
              Group Rules
            </p>
            <p className="mt-1 font-mono-tabular text-[13.5px] font-semibold text-ink">
              {pluralize(status.directorySync.mappedGroupsCount, 'mapped rule')}
            </p>
            <p className="mt-0.5 text-[11.5px] text-mid">
              {formatConflictPolicyLabel(status.multiIdpPolicies.multiIdpConflictPolicy)}
            </p>
          </div>

          <div className="border-t border-line px-5 py-3.5 sm:border-l lg:border-t-0 lg:border-l-0">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted">
              Managed Users
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="font-mono-tabular text-[13.5px] font-semibold text-ink">
                {status.directorySync.activeUsersCount.toLocaleString('en-US')} active
              </span>
              {status.directorySync.identityConflictCount > 0 ? (
                <StatusTag
                  label={pluralize(status.directorySync.identityConflictCount, 'conflict')}
                  tone="alert"
                  mono
                />
              ) : null}
            </div>
            <p className="mt-0.5 font-mono-tabular text-[11.5px] text-muted">
              {status.directorySync.multiSourceUsersCount} multi-IdP
              {status.directorySync.offboardedUsersCount > 0
                ? ` · ${status.directorySync.offboardedUsersCount} offboarded`
                : ''}
            </p>
          </div>
        </div>

        {/* Conditional Action Required Strip */}
        {needsAttention ? (
          <div
            data-testid="idp-hero-action-strip"
            className="flex flex-wrap items-center justify-between gap-3 border-b border-status-alert-border bg-status-alert-bg/50 px-5 py-3"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-status-alert"
                strokeWidth={1.75}
              />
              <p className="text-xs leading-relaxed text-ink">
                {formattedRemediation || formattedDetail}
              </p>
            </div>
            {canManageIdentity ? (
              <button
                type="button"
                data-testid="btn-hero-fix-wizard"
                onClick={handleFixInWizard}
                className="ledger-btn-secondary h-8 shrink-0 border-status-alert-border bg-card px-3 text-xs font-medium text-ink hover:border-plot hover:text-plot"
              >
                Fix in Wizard
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Connected Identity Providers List */}
        <div className="divide-y divide-line" data-testid="idp-sources-list">
          {sortedSources.length === 0 ? (
            <PrelineEmptyState
              title="No identity provider sources registered"
              description="Connect Google Cloud Identity, Microsoft Entra ID, Generic OIDC, or Standalone Local using the guided setup wizard."
              actionLabel={canManageIdentity ? 'Add Identity Source' : undefined}
              onAction={canManageIdentity ? handlePrimaryAddSourceClick : undefined}
            />
          ) : (
            sortedSources.map((source) => {
              const item = statusBySourceId.get(source.sourceId);
              const rowStatus = overallStatusBadgeSpec(
                item?.overallStatus ??
                  (isStandaloneProvider(source.provider) ? 'local_mode' : 'connected'),
              );
              const endpointValue = deriveReadOnlyEndpoint(source, item);
              const isTestingThis = testingSourceId === source.sourceId;
              const isSyncingThis =
                syncingSourceId === source.sourceId || syncingSourceId === 'all';
              const isConfirmingRemove = confirmRemoveSourceId === source.sourceId;
              const canRemove =
                canManageIdentity && !source.isPrimary && sortedSources.length > 1;
              const canSetPrimary = canManageIdentity && !source.isPrimary;
              const showPerSourceSync =
                canManageIdentity &&
                sortedSources.length > 1 &&
                source.enabled &&
                !isStandaloneProvider(source.provider);

              const copyTarget: { key: string; label: string; value: string } | null =
                source.provider === 'gcp_cloud_identity' &&
                status.controlPlaneServiceAccountEmail
                  ? {
                      key: `sa-${source.sourceId}`,
                      label: 'Service Account',
                      value: status.controlPlaneServiceAccountEmail,
                    }
                  : source.provider === 'entra_id' || source.provider === 'generic_oidc'
                    ? {
                        key: `uri-${source.sourceId}`,
                        label: 'Redirect URI',
                        value: status.oidcRedirectUri,
                      }
                    : source.provider === 'saml_sso'
                      ? {
                          key: `saml-meta-${source.sourceId}`,
                          label: 'SP Metadata URL',
                          value: `${window.location.origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`,
                        }
                      : null;

              const testInfo = formatLiveTestStatusShort(source.lastLiveTestStatus);
              const providerLabel = formatIdpProviderLabel(source.provider);
              const showProviderSubtitle =
                source.name.trim().toLowerCase() !== providerLabel.trim().toLowerCase();

              return (
                <div
                  key={source.sourceId}
                  data-testid={`idp-source-row-${source.sourceId}`}
                  className="flex flex-col gap-3 px-5 py-4 transition-colors hover:bg-surface-hover/65 lg:flex-row lg:items-center lg:justify-between"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3.5">
                    <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-line bg-well/70">
                      {renderProviderIcon(source.provider)}
                    </span>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13.5px] font-semibold text-ink">
                          {source.name}
                        </span>
                        {showProviderSubtitle ? (
                          <span className="text-xs text-muted">{providerLabel}</span>
                        ) : null}
                        {source.isPrimary ? (
                          <StatusTag label="PRIMARY" tone="cobalt" mono />
                        ) : (
                          <StatusTag label={`PRIORITY #${source.priority}`} tone="neutral" mono />
                        )}
                        {!source.enabled ? (
                          <StatusTag label="DISABLED" tone="neutral" mono />
                        ) : null}
                        <StatusTag label={rowStatus.label} tone={rowStatus.tone} />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-mid">
                        <span
                          className="max-w-[300px] truncate font-mono-tabular text-[11.5px] text-ink"
                          title={endpointValue}
                        >
                          {endpointValue}
                        </span>

                        {source.allowedDomains.length > 0 ? (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            {source.allowedDomains.slice(0, 3).map((dom) => (
                              <span
                                key={dom}
                                className="rounded-md border border-line bg-well/70 px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-mid"
                              >
                                @{dom}
                              </span>
                            ))}
                            {source.allowedDomains.length > 3 ? (
                              <span className="font-mono-tabular text-[10.5px] text-muted">
                                +{source.allowedDomains.length - 3}
                              </span>
                            ) : null}
                          </span>
                        ) : null}

                        {copyTarget ? (
                          <button
                            type="button"
                            data-testid={`copy-target-${source.sourceId}`}
                            onClick={() => handleHeroCopy(copyTarget.key, copyTarget.value)}
                            title={`Copy ${copyTarget.label}: ${copyTarget.value}`}
                            className="inline-flex max-w-[290px] items-center gap-1 rounded-md border border-line bg-well/60 px-2 py-0.5 font-mono-tabular text-[10.5px] text-mid transition-colors hover:border-plot hover:bg-card hover:text-plot"
                          >
                            {heroCopiedKey === copyTarget.key ? (
                              <Check className="h-3 w-3 shrink-0 text-positive" strokeWidth={2} />
                            ) : (
                              <Copy className="h-3 w-3 shrink-0 text-muted" strokeWidth={1.75} />
                            )}
                            <span className="truncate">
                              {heroCopiedKey === copyTarget.key
                                ? `Copied ${copyTarget.label}`
                                : `${copyTarget.label}: ${copyTarget.value}`}
                            </span>
                          </button>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono-tabular text-[11px] text-muted">
                        <span title={formatDateTime(source.lastLiveTestAt)}>
                          Live test:{' '}
                          <span className={testInfo.className}>{testInfo.label}</span>
                          {source.lastLiveTestAt
                            ? ` (${formatRelativeTime(source.lastLiveTestAt)})`
                            : ''}
                        </span>
                        <span className="text-line-strong">·</span>
                        <span title={formatDateTime(source.lastSyncAt)}>
                          Last sync: {formatRelativeTime(source.lastSyncAt)}
                        </span>
                        {item ? (
                          <>
                            <span className="text-line-strong">·</span>
                            <span>{pluralize(item.mappedGroupsCount, 'rule')}</span>
                            <span className="text-line-strong">·</span>
                            <span>{item.linkedUsersCount} linked</span>
                          </>
                        ) : null}
                        {source.clientSecretRef ? (
                          <>
                            <span className="text-line-strong">·</span>
                            <span
                              className="max-w-[200px] truncate text-mid"
                              title={`Client Secret Ref: ${source.clientSecretRef}`}
                            >
                              Secret ref configured
                            </span>
                          </>
                        ) : null}
                      </div>

                      {/* SCIM 2.0 Push Provisioning Controls (per external IdP source) */}
                      {!isStandaloneProvider(source.provider) ? (
                        <div
                          data-testid={`scim-panel-${source.sourceId}`}
                          className="mt-2 space-y-2 rounded-lg border border-line bg-paper/75 px-3 py-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-ink">SCIM 2.0 Push</span>
                              <StatusTag
                                label={
                                  !source.scimEnabled
                                    ? 'Off'
                                    : !scimBaseUrl
                                      ? 'Not reachable'
                                      : source.scimTokenConfigured
                                        ? 'On'
                                        : 'Needs a token'
                                }
                                tone={
                                  !source.scimEnabled
                                    ? 'neutral'
                                    : scimBaseUrl && source.scimTokenConfigured
                                      ? 'healthy'
                                      : 'alert'
                                }
                              />
                              {scimBaseUrl ? (
                                <button
                                  type="button"
                                  data-testid={`copy-scim-url-${source.sourceId}`}
                                  onClick={() =>
                                    handleHeroCopy(`scim-url-${source.sourceId}`, scimBaseUrl)
                                  }
                                  title={`Copy SCIM address: ${scimBaseUrl}`}
                                  className="inline-flex max-w-[280px] items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[10.5px] text-mid transition-colors hover:border-plot hover:text-plot"
                                >
                                  {heroCopiedKey === `scim-url-${source.sourceId}` ? (
                                    <Check
                                      className="h-3 w-3 shrink-0 text-positive"
                                      strokeWidth={2}
                                    />
                                  ) : (
                                    <Copy
                                      className="h-3 w-3 shrink-0 text-muted"
                                      strokeWidth={1.75}
                                    />
                                  )}
                                  <span className="truncate">
                                    {heroCopiedKey === `scim-url-${source.sourceId}`
                                      ? 'Copied'
                                      : scimBaseUrl}
                                  </span>
                                </button>
                              ) : null}
                            </div>

                            {canManageIdentity ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-mid">
                                  <span>Enabled</span>
                                  <button
                                    type="button"
                                    role="switch"
                                    data-testid={`toggle-scim-${source.sourceId}`}
                                    aria-checked={Boolean(source.scimEnabled)}
                                    aria-label={`Toggle SCIM 2.0 push provisioning for ${source.name}`}
                                    disabled={scimBusySourceId === source.sourceId}
                                    onClick={() => void handleToggleSourceScim(source)}
                                    className={cn(
                                      'relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:opacity-50',
                                      source.scimEnabled
                                        ? 'border-plot bg-plot'
                                        : 'border-line-strong bg-well',
                                    )}
                                  >
                                    <span
                                      className={cn(
                                        'inline-block h-3 w-3 rounded-full bg-white shadow-xs transition-transform',
                                        source.scimEnabled ? 'translate-x-3.5' : 'translate-x-0.5',
                                      )}
                                    />
                                  </button>
                                </label>

                                <button
                                  type="button"
                                  data-testid={`btn-rotate-scim-token-${source.sourceId}`}
                                  disabled={scimBusySourceId === source.sourceId}
                                  onClick={() => void handleRotateSourceScimToken(source)}
                                  className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                                >
                                  <KeyRound className="h-3 w-3 text-plot" strokeWidth={1.75} />
                                  {scimBusySourceId === source.sourceId
                                    ? 'Generating…'
                                    : source.scimTokenConfigured
                                      ? 'Rotate SCIM Token'
                                      : 'Generate SCIM Token'}
                                </button>
                              </div>
                            ) : null}
                          </div>

                          {!scimBaseUrl ? (
                            <p
                              data-testid={`scim-unreachable-${source.sourceId}`}
                              className="text-[11.5px] leading-relaxed text-mid"
                            >
                              {SCIM_UNREACHABLE_TEXT}
                            </p>
                          ) : null}

                          {revealedScimTokens[source.sourceId] ? (
                            <div
                              data-testid={`scim-token-reveal-${source.sourceId}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-healthy-border bg-positive-soft/60 px-3 py-2"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <p className="text-[11px] font-semibold text-positive">
                                  One-Time SCIM Bearer Token — copy now (shown once)
                                </p>
                                <code className="block truncate font-mono-tabular text-[11px] text-ink select-all">
                                  {revealedScimTokens[source.sourceId]}
                                </code>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  data-testid={`btn-copy-scim-token-${source.sourceId}`}
                                  onClick={() =>
                                    handleHeroCopy(
                                      `scim-tok-${source.sourceId}`,
                                      revealedScimTokens[source.sourceId],
                                    )
                                  }
                                  className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                                >
                                  {heroCopiedKey === `scim-tok-${source.sourceId}` ? (
                                    <Check className="h-3 w-3 text-positive" />
                                  ) : (
                                    <Copy className="h-3 w-3" />
                                  )}
                                  {heroCopiedKey === `scim-tok-${source.sourceId}`
                                    ? 'Copied'
                                    : 'Copy Token'}
                                </button>
                                <button
                                  type="button"
                                  aria-label="Dismiss one-time SCIM token"
                                  onClick={() =>
                                    setRevealedScimTokens((prev) => {
                                      const next = { ...prev };
                                      delete next[source.sourceId];
                                      return next;
                                    })
                                  }
                                  className="grid size-7 place-items-center rounded-md text-muted hover:bg-well hover:text-ink"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {canManageIdentity ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5 lg:justify-end">
                      <button
                        type="button"
                        data-testid={`btn-live-test-source-${source.sourceId}`}
                        disabled={Boolean(testingSourceId)}
                        onClick={() => void handleRunLiveTest(source)}
                        className="ledger-btn-secondary h-8 px-2.5 text-xs"
                      >
                        <Activity
                          className={`h-3.5 w-3.5 text-plot ${isTestingThis ? 'animate-pulse' : ''}`}
                          strokeWidth={1.75}
                        />
                        {isTestingThis ? 'Testing…' : 'Live Test'}
                      </button>

                      <button
                        type="button"
                        data-testid={`btn-configure-source-${source.sourceId}`}
                        onClick={() =>
                          handleLaunchWizard({ type: 'edit', source, initialStep: 2 })
                        }
                        className="ledger-btn-secondary h-8 px-2.5 text-xs"
                      >
                        <Settings className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
                        Configure
                      </button>

                      <button
                        type="button"
                        data-testid={`btn-edit-source-drawer-${source.sourceId}`}
                        onClick={() => openSourceConfigDrawer(source)}
                        title="Edit source credentials, secret ref, and sync settings"
                        className="ledger-btn-secondary h-8 px-2.5 text-xs"
                      >
                        <Pencil className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
                        Edit
                      </button>

                      {showPerSourceSync ? (
                        <button
                          type="button"
                          data-testid={`btn-sync-source-${source.sourceId}`}
                          disabled={Boolean(syncingSourceId)}
                          onClick={() => void handleRunSync(false, source.sourceId)}
                          className="ledger-btn-secondary h-8 px-2.5 text-xs"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 text-mid ${isSyncingThis ? 'animate-spin' : ''}`}
                            strokeWidth={1.75}
                          />
                          {syncingSourceId === source.sourceId ? 'Syncing…' : 'Sync'}
                        </button>
                      ) : null}

                      {canSetPrimary ? (
                        <button
                          type="button"
                          data-testid={`btn-set-primary-source-${source.sourceId}`}
                          onClick={() => void handleSetPrimarySource(source)}
                          title="Promote this source to primary identity provider"
                          className="ledger-btn-secondary h-8 px-2.5 text-xs"
                        >
                          <Star className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
                          Set Primary
                        </button>
                      ) : null}

                      {canRemove ? (
                        isConfirmingRemove ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              data-testid={`btn-confirm-remove-source-${source.sourceId}`}
                              onClick={() => {
                                setConfirmRemoveSourceId(null);
                                void handleDeleteSource(source);
                              }}
                              className="rounded-lg bg-red-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500"
                            >
                              Remove
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveSourceId(null)}
                              className="rounded-lg border border-line bg-card px-2 py-1.5 text-[11px] text-mid hover:bg-well"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid={`btn-remove-source-${source.sourceId}`}
                            onClick={() => setConfirmRemoveSourceId(source.sourceId)}
                            aria-label={`Remove ${source.name}`}
                            className="rounded-lg border border-line bg-card p-1.5 text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                          >
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        )
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        {/* Inline Live Test Checklist Panel */}
        {showInlineChecklist ? (
          <div
            data-testid="idp-hero-inline-live-test"
            className="space-y-2.5 border-t border-line bg-paper/70 px-5 py-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-ink">
                <Activity className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                <span>
                  Live Connection Diagnostics
                  {activeInlineSource ? ` — ${activeInlineSource.name}` : ''}
                </span>
              </div>
              <button
                type="button"
                data-testid="btn-close-inline-live-test"
                onClick={() => setInlineTestResult(null)}
                aria-label="Close live test diagnostics"
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted transition-colors hover:bg-well hover:text-ink"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                Dismiss
              </button>
            </div>

            <IdpLiveTestChecklist
              result={
                inlineTestResult &&
                (!testingSourceId || inlineTestResult.sourceId === testingSourceId)
                  ? inlineTestResult.result
                  : null
              }
              loading={Boolean(testingSourceId)}
              onRerun={
                activeInlineSource ? () => void handleRunLiveTest(activeInlineSource) : undefined
              }
              compact
            />
          </div>
        ) : null}

        {/* Compact Multi-IdP User Lifecycle Governance Footer Strip */}
        <div
          data-testid="idp-multi-governance-strip"
          className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-paper/65 px-5 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
            <div className="flex items-center gap-1.5">
              <span className="text-muted">Account Linking:</span>
              <span className="font-medium text-ink">
                {formatAccountLinkingLabel(status.multiIdpPolicies.accountLinkingPolicy)}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-muted">Conflict Precedence:</span>
              <span className="font-medium text-ink">
                {formatConflictPolicyLabel(status.multiIdpPolicies.multiIdpConflictPolicy)}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-muted">Cross-Source Offboarding:</span>
              <span className="font-medium text-ink">
                {formatCrossSourceOffboardLabel(status.multiIdpPolicies.crossSourceOffboardPolicy)}
              </span>
            </div>
          </div>

          {canManageIdentity ? (
            <button
              type="button"
              id="btn-edit-multi-idp-rules"
              data-testid="btn-edit-multi-idp-rules"
              onClick={openPoliciesDrawer}
              className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
            >
              <SlidersHorizontal className="h-3 w-3 text-mid" strokeWidth={1.75} />
              Edit Multi-IdP Rules
            </button>
          ) : null}
        </div>
      </section>

      {!canManageIdentity ? (
        <div
          data-testid="identity-bu-admin-readonly-note"
          className="rounded-lg border border-line bg-paper px-4 py-2.5 text-xs text-mid"
        >
          <strong className="font-semibold text-ink">Read-only view:</strong> Platform-wide
          Identity Provider configuration, role assignment mode, directory sync, and group mappings
          are managed by Org Admins. Manage users in your Business Unit from{' '}
          <strong className="font-semibold text-ink">Budgets → People</strong>.
        </div>
      ) : null}

      {/* 1B. Role & Lifecycle Management Mode Selector */}
      <section
        data-testid="identity-role-management-card"
        className="preline-card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-center gap-2.5">
            <SlidersHorizontal className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[14.5px] font-semibold text-ink">
                  Role &amp; Lifecycle Management Mode
                </h2>
                <StatusTag
                  label={
                    isPlatformManagedMode
                      ? 'Platform-Managed Roles'
                      : 'IdP Group-Mapped Roles'
                  }
                  tone={isPlatformManagedMode ? 'cobalt' : 'neutral'}
                />
              </div>
              <p className="mt-0.5 text-xs text-muted">
                Choose whether your IdP only syncs user directory &amp; offboarding or also drives
                RBAC roles from security groups.
              </p>
            </div>
          </div>

          {!canManageIdentity ? <StatusTag label="READ-ONLY" tone="neutral" mono /> : null}
        </div>

        <div className="space-y-4 p-5">
          <div
            role="radiogroup"
            aria-label="Role and lifecycle management mode"
            className="grid grid-cols-1 gap-3.5 md:grid-cols-2"
          >
            <button
              type="button"
              id="role-mode-platform-managed"
              data-testid="role-mode-platform-managed"
              role="radio"
              aria-checked={isPlatformManagedMode}
              disabled={!canManageIdentity || savingRoleMode}
              onClick={() => void handleChangeRoleManagementMode('platform_managed')}
              className={cn(
                'rounded-xl border p-4 text-left transition-colors',
                isPlatformManagedMode
                  ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                  : 'border-line bg-card hover:bg-surface-hover',
                !canManageIdentity && 'cursor-default opacity-85 hover:bg-card',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-ink">
                  <Users className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
                  Platform-Managed Roles
                </span>
                <div className="flex items-center gap-1.5">
                  <StatusTag label="Recommended" tone="cobalt" />
                  {isPlatformManagedMode ? <StatusTag label="Active" tone="healthy" /> : null}
                </div>
              </div>
              <p className="mt-1.5 text-[11.5px] font-medium text-ink">
                IdP syncs user directory &amp; employment status automatically
              </p>
              <p className="mt-1 text-xs leading-relaxed text-mid">
                Admins manage RBAC roles and team assignments directly inside this platform. When
                users leave or are disabled in your IdP, they are automatically offboarded and all
                keys and enrolled devices are revoked.
              </p>
            </button>

            <button
              type="button"
              id="role-mode-idp-group-mapped"
              data-testid="role-mode-idp-group-mapped"
              role="radio"
              aria-checked={!isPlatformManagedMode}
              disabled={!canManageIdentity || savingRoleMode}
              onClick={() => void handleChangeRoleManagementMode('idp_group_mapped')}
              className={cn(
                'rounded-xl border p-4 text-left transition-colors',
                !isPlatformManagedMode
                  ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                  : 'border-line bg-card hover:bg-surface-hover',
                !canManageIdentity && 'cursor-default opacity-85 hover:bg-card',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold text-ink">
                  <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
                  IdP Group-Mapped Roles
                </span>
                {!isPlatformManagedMode ? <StatusTag label="Active" tone="healthy" /> : null}
              </div>
              <p className="mt-1.5 text-[11.5px] font-medium text-ink">
                IdP security groups assign roles &amp; teams on sync/login
              </p>
              <p className="mt-1 text-xs leading-relaxed text-mid">
                Priority-ordered Google Groups, Microsoft Entra Security Groups, or OIDC claims
                automatically resolve Business Units, Teams, and RBAC roles on every login and sync.
              </p>
            </button>
          </div>

          {sources.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper/65 px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-muted">Per-Source Mode:</span>
                {sources.map((src) => {
                  const srcMode = src.roleManagementMode ?? activeRoleManagementMode;
                  return (
                    <span
                      key={src.sourceId}
                      className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-0.5 text-[11px]"
                    >
                      <span className="font-medium text-ink">{src.name}</span>
                      <span className="text-muted">·</span>
                      <span className="font-mono-tabular text-mid">
                        {srcMode === 'platform_managed' ? 'Platform-Managed' : 'Group-Mapped'}
                      </span>
                      {canManageIdentity ? (
                        <button
                          type="button"
                          data-testid={`btn-edit-source-quick-${src.sourceId}`}
                          onClick={() => openSourceConfigDrawer(src)}
                          aria-label={`Configure ${src.name} role mode and settings`}
                          className="ml-0.5 rounded p-0.5 text-muted hover:bg-well hover:text-plot"
                        >
                          <Pencil className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {/* 1C. Automatic Sync & Offboarding Status Card (Featured in Platform-Managed Mode) */}
      {isPlatformManagedMode ? (
        <section
          data-testid="identity-auto-sync-card"
          className="preline-card overflow-hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="flex items-center gap-2.5">
              <Clock className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[14.5px] font-semibold text-ink">
                    Automatic Sync &amp; Offboarding Status
                  </h2>
                  <StatusTag
                    label={
                      autoOffboardInput && hasExternalIdpSource
                        ? `Active · Every ${syncIntervalInput}m`
                        : 'Manual'
                    }
                    tone={autoOffboardInput && hasExternalIdpSource ? 'healthy' : 'neutral'}
                    mono
                  />
                </div>
                <p className="mt-0.5 text-xs text-muted">
                  Background directory reconciliation keeps employment status synchronized and
                  immediately revokes keys/devices when users depart your IdP.
                </p>
              </div>
            </div>

            {canManageIdentity ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  id="btn-autosync-dryrun"
                  data-testid="btn-autosync-dryrun"
                  disabled={Boolean(syncingSourceId)}
                  onClick={() => void handleRunSync(true)}
                  className="ledger-btn-secondary h-8 px-3 text-xs"
                >
                  Dry-Run Preview
                </button>
                <button
                  type="button"
                  id="btn-autosync-now"
                  data-testid="btn-autosync-now"
                  disabled={Boolean(syncingSourceId)}
                  onClick={() => void handleRunSync(false)}
                  className="ledger-btn-primary h-8 px-3 text-xs"
                >
                  <RefreshCw
                    className={cn('h-3.5 w-3.5', syncingSourceId && 'animate-spin')}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                  {syncingSourceId ? 'Syncing…' : 'Sync Directory Now'}
                </button>
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-1 divide-y divide-line bg-paper/60 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            {/* Metric 1: Sync Interval */}
            <div className="px-5 py-4">
              <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
                Sync Interval
              </p>
              {canManageIdentity ? (
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    id="identity-sync-interval-input"
                    data-testid="identity-sync-interval-input"
                    type="number"
                    min={5}
                    max={1440}
                    aria-label="Sync interval in minutes"
                    value={syncIntervalInput}
                    onChange={(e) => setSyncIntervalInput(e.target.value)}
                    className="ledger-input h-8 w-20 py-1 font-mono-tabular text-xs"
                  />
                  <span className="text-xs text-muted">min</span>
                  {autoSyncIntervalDirty ? (
                    <button
                      type="button"
                      data-testid="btn-save-sync-interval"
                      disabled={savingAutoSync}
                      onClick={() => void handleSaveAutoSyncSettings()}
                      className="ledger-btn-primary h-7 px-2.5 text-[11px]"
                    >
                      {savingAutoSync ? 'Saving…' : 'Save'}
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="mt-1.5 font-mono-tabular text-[14px] font-semibold text-ink">
                  Every {syncIntervalInput}m
                </p>
              )}
              <p className="mt-1 text-[11px] text-muted">Allowed range: 5–1,440 min</p>
            </div>

            {/* Metric 2: Automatic Offboarding Toggle */}
            <div className="border-t border-line px-5 py-4 sm:border-t-0 sm:border-l lg:border-l-0">
              <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
                Automatic Offboarding
              </p>
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-ink">
                  {autoOffboardInput ? 'Enabled' : 'Disabled'}
                </span>
                {canManageIdentity ? (
                  <button
                    type="button"
                    role="switch"
                    id="toggle-auto-offboard"
                    data-testid="toggle-auto-offboard"
                    aria-checked={autoOffboardInput}
                    aria-label="Toggle automatic offboarding"
                    disabled={savingAutoSync}
                    onClick={() => {
                      const next = !autoOffboardInput;
                      setAutoOffboardInput(next);
                      void handleSaveAutoSyncSettings(syncIntervalInput, next);
                    }}
                    className={cn(
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                      autoOffboardInput
                        ? 'border-plot bg-plot'
                        : 'border-line-strong bg-well',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform',
                        autoOffboardInput ? 'translate-x-4.5' : 'translate-x-0.5',
                      )}
                    />
                  </button>
                ) : (
                  <StatusTag
                    label={autoOffboardInput ? 'ON' : 'OFF'}
                    tone={autoOffboardInput ? 'healthy' : 'neutral'}
                    mono
                  />
                )}
              </div>
              <p className="mt-1 text-[11px] text-muted">
                Revokes virtual keys &amp; DPoP devices automatically
              </p>
            </div>

            {/* Metric 3: Last Sync & Next Scheduled Sync */}
            <div className="border-t border-line px-5 py-4 lg:border-t-0">
              <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
                Sync Schedule
              </p>
              <p
                className="mt-1.5 font-mono-tabular text-[13px] font-semibold text-ink"
                title={formatDateTime(status.directorySync.lastSyncAt)}
              >
                Last: {formatRelativeTime(status.directorySync.lastSyncAt)}
              </p>
              <p
                data-testid="identity-next-scheduled-sync"
                className="mt-0.5 font-mono-tabular text-[11.5px] text-mid"
                title={formatDateTime(status.nextScheduledSyncAt)}
              >
                Next:{' '}
                {status.nextScheduledSyncAt
                  ? formatRelativeTime(status.nextScheduledSyncAt)
                  : hasExternalIdpSource
                    ? `in ${syncIntervalInput}m`
                    : 'Manual'}
              </p>
            </div>

            {/* Metric 4: Offboarded by IdP Count */}
            <div className="border-t border-line px-5 py-4 sm:border-l lg:border-t-0 lg:border-l-0">
              <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
                Offboarded by IdP
              </p>
              <p
                data-testid="identity-offboarded-idp-count"
                className="mt-1.5 font-mono-tabular text-[20px] leading-tight font-semibold text-ink"
              >
                {offboardedByIdpCount.toLocaleString('en-US')}
              </p>
              <p className="mt-0.5 text-[11px] text-muted">
                {offboardedByIdpCount === 1 ? 'user revoked via IdP' : 'users revoked via IdP'}
              </p>
            </div>
          </div>

          {showWorkspaceUserReaderTip ? (
            <div
              data-testid="identity-workspace-reader-tip"
              className="flex flex-wrap items-center justify-between gap-2.5 border-t border-accent-border bg-accent-subtle/40 px-5 py-2.5 text-xs"
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1 text-mid">
                <Info
                  className="h-3.5 w-3.5 shrink-0 text-plot"
                  strokeWidth={1.8}
                  aria-hidden="true"
                />
                <span className="font-semibold text-ink">Google Workspace tip:</span>
                <span>Assign</span>
                {workspaceReaderSaEmail ? (
                  <button
                    type="button"
                    data-testid="btn-copy-workspace-reader-sa"
                    title={`Copy Service Account email: ${workspaceReaderSaEmail}`}
                    onClick={() =>
                      handleHeroCopy('workspace-reader-sa', workspaceReaderSaEmail)
                    }
                    className="inline-flex max-w-[300px] items-center gap-1 rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink transition-colors hover:border-plot hover:text-plot"
                  >
                    {heroCopiedKey === 'workspace-reader-sa' ? (
                      <Check className="h-3 w-3 shrink-0 text-positive" strokeWidth={2} />
                    ) : (
                      <Copy className="h-3 w-3 shrink-0 text-muted" strokeWidth={1.75} />
                    )}
                    <span className="truncate">
                      {heroCopiedKey === 'workspace-reader-sa'
                        ? 'Copied'
                        : workspaceReaderSaEmail}
                    </span>
                  </button>
                ) : (
                  <span className="font-medium text-ink">
                    the Control Plane Service Account
                  </span>
                )}
                <span>under</span>
                <span className="font-medium text-ink">
                  Google Admin Console → Account → Admin roles → User Management Reader
                </span>
                <span>to enable suspended-user detection.</span>
              </div>
              <button
                type="button"
                data-testid="btn-dismiss-workspace-reader-tip"
                aria-label="Dismiss Google Workspace User Management Reader tip"
                onClick={() => setDismissedWorkspaceReaderTip(true)}
                className="grid size-6 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-well hover:text-ink"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {circuitBreakerWarning ? (
            <div
              role="alert"
              data-testid="identity-circuit-breaker-warning"
              className="flex items-start gap-2.5 border-t border-status-alert-border bg-status-alert-bg/55 px-5 py-3 text-xs"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-status-alert"
                strokeWidth={1.8}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <span className="font-semibold text-status-alert">
                  Offboarding Circuit Breaker Triggered:
                </span>{' '}
                <span className="text-ink">{circuitBreakerWarning}</span>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 1D. Auth Transition Controls Card (Standalone -> Hybrid -> IdP-Enforced) */}
      <section
        data-testid="identity-auth-transition-card"
        className="preline-card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
            <div>
              <h2 className="text-[14px] font-semibold text-ink">
                Authentication Transition Posture
              </h2>
              <p className="text-xs text-muted">
                Zero-downtime progression from Standalone Local to Hybrid SSO and IdP-Enforced sign-in.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canManageIdentity && isStandaloneStage ? (
              <button
                type="button"
                id="btn-transition-connect-idp"
                data-testid="btn-transition-connect-idp"
                onClick={() => openSourceConfigDrawer()}
                className="ledger-btn-primary h-8 px-3 text-xs"
              >
                Connect External IdP
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
              </button>
            ) : null}

            {canManageIdentity && isHybridStage ? (
              <button
                type="button"
                id="btn-retire-local-password"
                data-testid="btn-retire-local-password"
                disabled={!status.adminSsoVerified || updatingAuthTransition}
                title={
                  status.adminSsoVerified
                    ? 'Retire local password login and enforce enterprise SSO'
                    : 'Complete one verified SSO sign-in as an Org Admin first'
                }
                onClick={() => setConfirmRetireLocalOpen(true)}
                className="ledger-btn-primary h-8 px-3 text-xs disabled:cursor-not-allowed disabled:opacity-55"
              >
                <Lock className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                Retire Local Password
              </button>
            ) : null}

            {canManageIdentity &&
            isIdpEnforcedStage &&
            status.authMode !== 'gcp_identity' ? (
              <button
                type="button"
                id="btn-reenable-hybrid"
                data-testid="btn-reenable-hybrid"
                disabled={updatingAuthTransition}
                onClick={() => void handleUpdateBootstrapRetired(false)}
                className="ledger-btn-secondary h-8 px-3 text-xs"
              >
                {updatingAuthTransition ? 'Updating…' : 'Re-enable Hybrid Fallback'}
              </button>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-3">
          {/* Stage 1 */}
          <div
            className={cn(
              'rounded-lg border px-3.5 py-3 text-xs',
              isStandaloneStage
                ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/20'
                : 'border-line bg-paper/60',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-ink">1. Standalone Local</span>
              {isStandaloneStage ? (
                <StatusTag label="Current" tone="cobalt" />
              ) : (
                <Check className="h-3.5 w-3.5 text-positive" strokeWidth={2.2} aria-hidden="true" />
              )}
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-mid">
              Direct email + password sign-in. Connect Entra ID, Google Cloud Identity, or OIDC
              anytime without redeploying.
            </p>
          </div>

          {/* Stage 2 */}
          <div
            className={cn(
              'rounded-lg border px-3.5 py-3 text-xs',
              isHybridStage
                ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/20'
                : 'border-line bg-paper/60',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-ink">2. Hybrid Transition</span>
              {isHybridStage ? (
                <StatusTag label="Current" tone="cobalt" />
              ) : isIdpEnforcedStage ? (
                <Check className="h-3.5 w-3.5 text-positive" strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <span className="font-mono-tabular text-[10.5px] text-muted">Next</span>
              )}
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-mid">
              SSO and local passwords both work cleanly while admins verify enterprise SSO login
              with zero lockout risk.
            </p>
            {isHybridStage ? (
              <p className="mt-1.5 font-mono-tabular text-[11px] font-medium">
                {status.adminSsoVerified ? (
                  <span className="text-positive">
                    SSO verified by {status.lastVerifiedAdminSsoEmail || 'Org Admin'}
                  </span>
                ) : (
                  <span className="text-status-alert">
                    Verify 1 Org Admin SSO sign-in to unlock password retirement
                  </span>
                )}
              </p>
            ) : null}
          </div>

          {/* Stage 3 */}
          <div
            className={cn(
              'rounded-lg border px-3.5 py-3 text-xs',
              isIdpEnforcedStage
                ? 'border-status-healthy-border bg-positive-soft/50 ring-1 ring-positive/20'
                : 'border-line bg-paper/60',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-ink">3. IdP Enforced</span>
              {isIdpEnforcedStage ? (
                <StatusTag label="Enforced" tone="healthy" />
              ) : (
                <span className="font-mono-tabular text-[10.5px] text-muted">Target</span>
              )}
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-mid">
              Local password login retired. All sign-ins flow exclusively through your enterprise
              identity provider.
            </p>
          </div>
        </div>
      </section>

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

          {isPlatformManagedMode ? (
            <div
              data-testid="platform-managed-mappings-note"
              className="preline-card flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-xs"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-ink">
                    Group mappings are optional in Platform-Managed Roles mode
                  </span>
                  <StatusTag label="PLATFORM-MANAGED" tone="cobalt" mono />
                </div>
                <p className="max-w-2xl leading-relaxed text-mid">
                  Your IdP automatically syncs user directory membership and offboarding status,
                  while admins manage roles and team assignments directly inside{' '}
                  <strong className="font-medium text-ink">Budgets → People</strong>. You can switch
                  to group-driven role assignment anytime.
                </p>
              </div>

              {canManageIdentity ? (
                <button
                  type="button"
                  data-testid="btn-switch-to-group-mapped"
                  disabled={savingRoleMode}
                  onClick={() => void handleChangeRoleManagementMode('idp_group_mapped')}
                  className="ledger-btn-secondary h-8 shrink-0 px-3 text-xs"
                >
                  Switch to IdP Group-Mapped Roles
                </button>
              ) : null}
            </div>
          ) : null}

          {isPlatformManagedMode ? (
            <details
              data-testid="optional-group-mappings-disclosure"
              className="ledger-surface group overflow-hidden"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-3.5 text-xs font-semibold text-ink transition-colors hover:bg-surface-hover">
                <span className="flex items-center gap-2">
                  <span>Optional IdP Group Mapping Rules ({filteredMappings.length})</span>
                  <span className="font-normal text-muted">
                    — Not required while Platform-Managed Roles is active
                  </span>
                </span>
                <ChevronDown
                  className="h-4 w-4 text-muted transition-transform group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <div className="border-t border-line">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
                  <p className="text-xs text-muted">
                    Existing group rules remain saved if you switch back to IdP Group-Mapped Roles.
                  </p>
                  {canManageIdentity ? (
                    <button
                      type="button"
                      id="btn-add-mapping"
                      data-testid="btn-add-mapping"
                      onClick={() => openMappingDrawerWithGroup()}
                      className="ledger-btn-secondary h-8 px-3 text-xs"
                    >
                      <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                      Add Optional Rule
                    </button>
                  ) : null}
                </div>
                {filteredMappings.length === 0 ? (
                  <div className="px-5 py-6 text-center text-xs text-muted">
                    No optional IdP group mapping rules configured.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[720px] border-collapse text-left text-xs">
                      <thead>
                        <tr>
                          <th className="ledger-th">Provider</th>
                          <th className="ledger-th">IdP Group</th>
                          <th className="ledger-th">Target BU / Team</th>
                          <th className="ledger-th">Role</th>
                          <th className="ledger-th text-right">Priority</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {filteredMappings.map((m) => (
                          <tr key={m.mappingId} className="hover:bg-surface-hover">
                            <td className="px-3.5 py-2.5">
                              <StatusTag
                                label={formatIdpProviderLabel(m.idpProvider)}
                                tone={providerTagTone(m.idpProvider)}
                              />
                            </td>
                            <td className="px-3.5 py-2.5">
                              <p className="font-medium text-ink">{m.idpGroupName}</p>
                              <p className="font-mono-tabular text-[11px] text-muted">
                                {m.idpGroupId}
                              </p>
                            </td>
                            <td className="px-3.5 py-2.5 text-mid">
                              {m.buName ?? m.buId} / {m.teamName ?? m.teamId}
                            </td>
                            <td className="px-3.5 py-2.5 text-mid">
                              {formatRoleLabel(m.assignedRole)}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-mono-tabular text-mid">
                              {m.priority}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </details>
          ) : (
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
          )}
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

                            {canManageIdentity ? (
                              user.userStatus === 'offboarded' || user.userStatus === 'suspended' ? (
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
                              )
                            ) : null}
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

      {/* Add / Edit Identity Source Drawer (Zero local_pilot block + Role Management Mode) */}
      <SlideOverDrawer
        open={sourceDrawerOpen}
        onClose={() => setSourceDrawerOpen(false)}
        title={
          editingSource
            ? `Configure Identity Source — ${editingSource.name}`
            : 'Connect Identity Provider Source'
        }
        subtitle={
          canAddSaml
            ? 'Connect Microsoft Entra ID, Google Cloud Identity, Generic OIDC, or SAML 2.0 Enterprise SSO directly without redeploying.'
            : 'Connect Microsoft Entra ID, Google Cloud Identity or Generic OIDC directly without redeploying.'
        }
        testId="identity-source-config-drawer"
        widthClass="max-w-xl"
        footer={
          <>
            <button
              type="button"
              onClick={() => setSourceDrawerOpen(false)}
              className="ledger-btn-secondary"
              disabled={savingSourceDrawer}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="identity-source-config-form"
              data-testid="btn-save-source-config"
              className="ledger-btn-primary"
              disabled={savingSourceDrawer}
            >
              {savingSourceDrawer
                ? 'Saving…'
                : editingSource
                  ? 'Save Source Changes'
                  : 'Connect Identity Source'}
            </button>
          </>
        }
      >
        <form
          id="identity-source-config-form"
          onSubmit={handleSaveSourceDrawer}
          className="space-y-4"
        >
          {sourceDrawerError ? (
            <div
              role="alert"
              className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {sourceDrawerError}
            </div>
          ) : null}

          <div>
            <label htmlFor="src-provider" className="ledger-label">
              Identity Provider
            </label>
            <select
              id="src-provider"
              data-testid="src-provider"
              value={srcProvider}
              onChange={(e) => {
                const next = e.target.value as IdpProvider;
                setSrcProvider(next);
                if (!editingSource) {
                  setSrcName(formatSourceProviderLabel(next));
                }
              }}
              className="ledger-input"
            >
              <option value="entra_id">Microsoft Entra ID (OIDC + Graph Sync)</option>
              <option value="gcp_cloud_identity">Google Cloud Identity / Workspace</option>
              <option value="generic_oidc">Generic OIDC (Okta / Ping / ThaID)</option>
              {canAddSaml || editingSource?.provider === 'saml_sso' ? (
                <option value="saml_sso">SAML 2.0 Enterprise SSO (Okta / Entra / ADFS)</option>
              ) : null}
              <option value="standalone_local">Standalone Local (No External IdP)</option>
            </select>
            <p className="ledger-hint" data-testid="src-provider-hint">
              {canAddSaml
                ? 'All enterprise identity providers can be connected directly from Standalone Local mode with zero redeployment.'
                : editingSource?.provider === 'saml_sso'
                  ? 'Google sign-in protects this site, so people must pass it before SAML sign-in can start.'
                  : 'SAML is not offered here because Google sign-in already protects this site.'}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="src-name" className="ledger-label">
                Display Name
              </label>
              <input
                id="src-name"
                data-testid="src-name"
                type="text"
                required
                value={srcName}
                onChange={(e) => setSrcName(e.target.value)}
                placeholder="e.g. Corporate Entra ID"
                className="ledger-input"
              />
            </div>

            <div>
              <label htmlFor="src-priority" className="ledger-label">
                Source Priority (1–1000)
              </label>
              <input
                id="src-priority"
                type="number"
                min={1}
                max={1000}
                value={srcPriority}
                onChange={(e) => setSrcPriority(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          {/* Role & Lifecycle Management Mode Selector for Source */}
          <div className="space-y-2">
            <label className="ledger-label">Role &amp; Lifecycle Management Mode</label>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                data-testid="src-role-mode-platform-managed"
                onClick={() => setSrcRoleMode('platform_managed')}
                className={cn(
                  'rounded-lg border p-3 text-left text-xs transition-colors',
                  srcRoleMode === 'platform_managed'
                    ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                    : 'border-line bg-card hover:bg-surface-hover',
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-semibold text-ink">Platform-Managed</span>
                  <StatusTag label="Recommended" tone="cobalt" />
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-mid">
                  IdP syncs user directory &amp; offboarding only; roles managed inside this platform.
                </p>
              </button>

              <button
                type="button"
                data-testid="src-role-mode-idp-group-mapped"
                onClick={() => setSrcRoleMode('idp_group_mapped')}
                className={cn(
                  'rounded-lg border p-3 text-left text-xs transition-colors',
                  srcRoleMode === 'idp_group_mapped'
                    ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                    : 'border-line bg-card hover:bg-surface-hover',
                )}
              >
                <span className="font-semibold text-ink">IdP Group-Mapped</span>
                <p className="mt-1 text-[11px] leading-relaxed text-mid">
                  IdP security groups automatically assign roles &amp; teams on sync/login.
                </p>
              </button>
            </div>
          </div>

          {/* Provider-Specific Fields */}
          {srcProvider === 'entra_id' ? (
            <div className="space-y-3 rounded-lg border border-line bg-paper/60 p-3.5">
              <div>
                <label htmlFor="src-entra-tenant" className="ledger-label">
                  Entra Tenant ID
                </label>
                <input
                  id="src-entra-tenant"
                  data-testid="src-entra-tenant"
                  type="text"
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={srcEntraTenantId}
                  onChange={(e) => {
                    const next = e.target.value;
                    setSrcEntraTenantId(next);
                    if (!srcEntraIssuerUrl.trim() && next.trim()) {
                      setSrcEntraIssuerUrl(
                        `https://login.microsoftonline.com/${encodeURIComponent(next.trim())}/v2.0`,
                      );
                    }
                  }}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="src-entra-client" className="ledger-label">
                  Application Client ID
                </label>
                <input
                  id="src-entra-client"
                  data-testid="src-entra-client"
                  type="text"
                  placeholder="11111111-1111-1111-1111-111111111111"
                  value={srcEntraClientId}
                  onChange={(e) => setSrcEntraClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="src-entra-issuer" className="ledger-label">
                  OIDC Issuer URL
                </label>
                <input
                  id="src-entra-issuer"
                  type="url"
                  placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                  value={srcEntraIssuerUrl}
                  onChange={(e) => setSrcEntraIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>
          ) : srcProvider === 'gcp_cloud_identity' ? (
            <div className="space-y-3 rounded-lg border border-line bg-paper/60 p-3.5">
              <div>
                <label htmlFor="src-gcp-domain" className="ledger-label">
                  Workspace / Cloud Identity Domain
                </label>
                <input
                  id="src-gcp-domain"
                  data-testid="src-gcp-domain"
                  type="text"
                  placeholder="company.example.com"
                  value={srcGcpDomain}
                  onChange={(e) => setSrcGcpDomain(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="src-gcp-customer" className="ledger-label">
                  Directory Customer ID
                </label>
                <input
                  id="src-gcp-customer"
                  type="text"
                  placeholder="C01234567"
                  value={srcGcpCustomerId}
                  onChange={(e) => setSrcGcpCustomerId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="src-gcp-client" className="ledger-label">
                  OAuth 2.0 Client ID (Optional for IAP)
                </label>
                <input
                  id="src-gcp-client"
                  type="text"
                  placeholder="123456789012-abc.apps.googleusercontent.com"
                  value={srcGcpClientId}
                  onChange={(e) => setSrcGcpClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>
          ) : srcProvider === 'generic_oidc' ? (
            <div className="space-y-3 rounded-lg border border-line bg-paper/60 p-3.5">
              <div>
                <label htmlFor="src-oidc-issuer" className="ledger-label">
                  OIDC Issuer URL
                </label>
                <input
                  id="src-oidc-issuer"
                  data-testid="src-oidc-issuer"
                  type="url"
                  placeholder="https://idp.company.example.com/oauth2/default"
                  value={srcOidcIssuerUrl}
                  onChange={(e) => setSrcOidcIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="src-oidc-client" className="ledger-label">
                    OIDC Client ID
                  </label>
                  <input
                    id="src-oidc-client"
                    type="text"
                    value={srcOidcClientId}
                    onChange={(e) => setSrcOidcClientId(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="src-oidc-groups" className="ledger-label">
                    Groups Claim Name
                  </label>
                  <input
                    id="src-oidc-groups"
                    type="text"
                    value={srcOidcGroupsClaim}
                    onChange={(e) => setSrcOidcGroupsClaim(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
            </div>
          ) : srcProvider === 'saml_sso' ? (
            <div
              data-testid="src-saml-fields"
              className="space-y-3 rounded-lg border border-line bg-paper/60 p-3.5"
            >
              {/* SP Metadata URL & ACS URL Copy Block */}
              <div className="space-y-2 rounded-lg border border-line bg-card p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                    Service Provider (SP) Endpoints
                  </span>
                  <span className="font-mono-tabular text-[10.5px] text-muted">
                    SAML 2.0 HTTP-POST
                  </span>
                </div>

                {(() => {
                  const spMetadataUrl = editingSource
                    ? `${window.location.origin}/api/v1/auth/saml/metadata/${encodeURIComponent(editingSource.sourceId)}`
                    : `${window.location.origin}/api/v1/auth/saml/metadata/<source-id>`;
                  const acsUrl = `${window.location.origin}/api/v1/auth/saml/acs`;
                  return (
                    <div className="space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-paper px-2.5 py-1.5">
                        <div className="min-w-0 flex-1">
                          <span className="block text-[10px] font-medium text-muted">
                            SP Metadata URL (Entity ID)
                          </span>
                          <code
                            data-testid="saml-sp-metadata-url"
                            className="block truncate font-mono-tabular text-[11px] text-ink"
                          >
                            {spMetadataUrl}
                          </code>
                        </div>
                        <button
                          type="button"
                          data-testid="btn-copy-saml-metadata-url"
                          onClick={() => handleHeroCopy('drawer-saml-meta', spMetadataUrl)}
                          className="ledger-btn-secondary h-7 shrink-0 px-2 text-[11px]"
                        >
                          {heroCopiedKey === 'drawer-saml-meta' ? (
                            <Check className="h-3 w-3 text-positive" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {heroCopiedKey === 'drawer-saml-meta' ? 'Copied' : 'Copy'}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 rounded-md border border-line bg-paper px-2.5 py-1.5">
                        <div className="min-w-0 flex-1">
                          <span className="block text-[10px] font-medium text-muted">
                            Assertion Consumer Service (ACS) URL
                          </span>
                          <code className="block truncate font-mono-tabular text-[11px] text-ink">
                            {acsUrl}
                          </code>
                        </div>
                        <button
                          type="button"
                          data-testid="btn-copy-saml-acs-url"
                          onClick={() => handleHeroCopy('drawer-saml-acs', acsUrl)}
                          className="ledger-btn-secondary h-7 shrink-0 px-2 text-[11px]"
                        >
                          {heroCopiedKey === 'drawer-saml-acs' ? (
                            <Check className="h-3 w-3 text-positive" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {heroCopiedKey === 'drawer-saml-acs' ? 'Copied' : 'Copy'}
                        </button>
                      </div>

                      {!editingSource ? (
                        <p className="text-[11px] text-muted">
                          Save this source to generate its permanent source-scoped SP Metadata URL.
                        </p>
                      ) : null}
                    </div>
                  );
                })()}
              </div>

              <div>
                <label htmlFor="src-saml-entity-id" className="ledger-label">
                  IdP Entity ID (Issuer)
                </label>
                <input
                  id="src-saml-entity-id"
                  data-testid="src-saml-entity-id"
                  type="text"
                  required
                  placeholder="https://sts.windows.net/<tenant-id>/ or http://www.okta.com/exk..."
                  value={srcSamlEntityId}
                  onChange={(e) => setSrcSamlEntityId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>

              <div>
                <label htmlFor="src-saml-sso-url" className="ledger-label">
                  IdP Single Sign-On URL
                </label>
                <input
                  id="src-saml-sso-url"
                  data-testid="src-saml-sso-url"
                  type="url"
                  required
                  placeholder="https://idp.company.example.com/app/saml/sso"
                  value={srcSamlSsoUrl}
                  onChange={(e) => setSrcSamlSsoUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>

              <div>
                <label htmlFor="src-saml-certificate-pem" className="ledger-label">
                  IdP X.509 Signing Certificate (PEM)
                </label>
                <textarea
                  id="src-saml-certificate-pem"
                  data-testid="src-saml-certificate-pem"
                  rows={5}
                  required
                  placeholder={'-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----'}
                  value={srcSamlCertificatePem}
                  onChange={(e) => setSrcSamlCertificatePem(e.target.value)}
                  className="ledger-input font-mono-tabular text-[11px]"
                />
                <p className="ledger-hint">
                  Public X.509 certificate used to verify XML digital signatures on SAML 2.0
                  assertions.
                </p>
              </div>
            </div>
          ) : null}

          {!isStandaloneProvider(srcProvider) && srcProvider !== 'saml_sso' ? (
            <div>
              <label htmlFor="src-client-secret-ref" className="ledger-label">
                Per-Source Client Secret Ref (Optional)
              </label>
              <input
                id="src-client-secret-ref"
                data-testid="src-client-secret-ref"
                type="text"
                placeholder="projects/<project>/secrets/<secret>/versions/latest"
                value={srcClientSecretRef}
                onChange={(e) => setSrcClientSecretRef(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                GCP Secret Manager resource path or uppercase env var name for this source&apos;s
                OIDC client secret. Leave blank to use the global server secret.
              </p>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="src-allowed-domains" className="ledger-label">
                Allowed Email Domains (Optional)
              </label>
              <input
                id="src-allowed-domains"
                type="text"
                placeholder="company.com, corp.example.com"
                value={srcAllowedDomains}
                onChange={(e) => setSrcAllowedDomains(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="src-sync-interval" className="ledger-label">
                Sync Interval (Minutes)
              </label>
              <input
                id="src-sync-interval"
                type="number"
                min={5}
                max={1440}
                value={srcSyncInterval}
                onChange={(e) => setSrcSyncInterval(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="space-y-2.5 border-t border-line pt-3 text-xs">
            <label className="flex items-center gap-2.5 font-medium text-ink">
              <input
                type="checkbox"
                checked={srcIsPrimary}
                onChange={(e) => setSrcIsPrimary(e.target.checked)}
                className="h-4 w-4 accent-plot"
              />
              Set as Primary Identity Provider
            </label>

            {!isStandaloneProvider(srcProvider) ? (
              <>
                <label className="flex items-center gap-2.5 font-medium text-ink">
                  <input
                    type="checkbox"
                    checked={srcAutoOffboard}
                    onChange={(e) => setSrcAutoOffboard(e.target.checked)}
                    className="h-4 w-4 accent-plot"
                  />
                  Automatically offboard users &amp; revoke keys when removed or disabled in IdP
                </label>

                <label className="flex items-start gap-2.5 font-medium text-ink">
                  <input
                    type="checkbox"
                    data-testid="src-scim-enabled"
                    checked={srcScimEnabled}
                    onChange={(e) => setSrcScimEnabled(e.target.checked)}
                    className="h-4 w-4 shrink-0 accent-plot"
                  />
                  <span>
                    Let this provider add and remove people through SCIM
                    <span
                      data-testid="src-scim-address"
                      className="mt-0.5 block text-[11.5px] font-normal text-mid"
                    >
                      {scimBaseUrl ? `SCIM address: ${scimBaseUrl}` : SCIM_UNREACHABLE_TEXT}
                    </span>
                  </span>
                </label>
              </>
            ) : null}
          </div>
        </form>
      </SlideOverDrawer>

      {/* Confirm Retire Local Password Modal */}
      {confirmRetireLocalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm retire local password login"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
          onClick={() => !updatingAuthTransition && setConfirmRetireLocalOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-line bg-card p-5 shadow-[var(--shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[15.5px] font-semibold text-ink">
              Retire Local Password Login?
            </h3>
            <p className="mt-1.5 text-[13px] leading-relaxed text-mid">
              This switches the platform to <strong>IdP-Enforced</strong> mode. Local email +
              password sign-in will be disabled for all users, and authentication will require your
              verified enterprise SSO provider.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmRetireLocalOpen(false)}
                className="ledger-btn-secondary"
                disabled={updatingAuthTransition}
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-retire-local-password"
                onClick={() => void handleUpdateBootstrapRetired(true)}
                className="ledger-btn-primary"
                disabled={updatingAuthTransition}
              >
                {updatingAuthTransition ? 'Retiring…' : 'Enforce SSO Only'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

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
