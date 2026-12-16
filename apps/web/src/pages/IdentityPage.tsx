import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DiscoveredIdpGroup,
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpProvider,
  IdpSyncResult,
  OpsCapabilities,
  PaginatedUsersResponse,
  PartnerFederationConfig,
  PartnerVerificationMethod,
  UnmappedUserPolicy,
  UserNode,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Code,
  Copy,
  Globe,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldOff,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  createIdpMapping,
  createPartnerConfig,
  deleteIdpMapping,
  deletePartnerConfig,
  discoverIdentityGroups,
  getHierarchy,
  getIdpConfig,
  getIdpMappings,
  getPaginatedUsers,
  getPartnerConfigs,
  revokeUser,
  runIdpSync,
  updateIdpConfig,
  updateIdpMapping,
  updatePartnerConfig,
  type DiscoverIdentityGroupsResponse,
} from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
  formatSyncModeLabel,
} from '../utils/format';

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function providerTagTone(provider: IdpProvider): 'healthy' | 'cobalt' | 'neutral' {
  if (provider === 'gcp_cloud_identity') return 'healthy';
  if (provider === 'entra_id' || provider === 'generic_oidc') return 'cobalt';
  return 'neutral';
}

function verificationMethodLabel(method: PartnerVerificationMethod): string {
  switch (method) {
    case 'jwks_url':
      return 'JWKS URL';
    case 'public_key_pem':
      return 'Public Key PEM';
    case 'hmac_secret':
      return 'HMAC Secret';
  }
}

interface IdpSyncPlannedAction {
  email: string;
  action: 'create' | 'update' | 'offboard' | 'reactivate' | 'skip_admin_suspended';
  fromTeam: string | null;
  toTeam: string | null;
  fromRole: UserRole | null;
  toRole: UserRole | null;
  reason: string;
}

type DetailedIdpSyncResult = IdpSyncResult & {
  plannedActions?: IdpSyncPlannedAction[];
};

function formatPlannedActionTag(action: IdpSyncPlannedAction['action']): {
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
  }
}

interface IdentityPageProps {
  onOpenPeople?: () => void;
  userRole?: UserRole | null;
  capabilities?: OpsCapabilities | null;
}

export function IdentityPage({
  onOpenPeople,
  userRole = null,
  capabilities = null,
}: IdentityPageProps) {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
  const [partners, setPartners] = useState<PartnerFederationConfig[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [usersRes, setUsersRes] = useState<PaginatedUsersResponse | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [debouncedUserSearch, setDebouncedUserSearch] = useState('');
  const [userPage, setUserPage] = useState(1);
  const [userPageSize, setUserPageSize] = useState(15);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Editable IdP Config form state
  const [activeProvider, setActiveProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [entraTenantId, setEntraTenantId] = useState('');
  const [entraClientId, setEntraClientId] = useState('');
  const [entraIssuerUrl, setEntraIssuerUrl] = useState('');
  const [gcpClientId, setGcpClientId] = useState('');
  const [gcpDomain, setGcpDomain] = useState('');
  const [gcpCustomerId, setGcpCustomerId] = useState('');
  const [oidcIssuerUrl, setOidcIssuerUrl] = useState('');
  const [oidcClientId, setOidcClientId] = useState('');
  const [oidcGroupsClaim, setOidcGroupsClaim] = useState('groups');
  const [oidcScopes, setOidcScopes] = useState('openid email profile');
  const [oidcAcrValues, setOidcAcrValues] = useState('');
  const [oidcCitizenIdClaim, setOidcCitizenIdClaim] = useState('');
  const [unmappedUserPolicy, setUnmappedUserPolicy] = useState<UnmappedUserPolicy>('deny');
  const [defaultTeamId, setDefaultTeamId] = useState('');
  const [allowLocalSelfRegistration, setAllowLocalSelfRegistration] = useState(false);
  const [bootstrapAdminRetired, setBootstrapAdminRetired] = useState(false);
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState('15');
  const [autoOffboardEnabled, setAutoOffboardEnabled] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);

  // Live Discovery & Directory Sync state
  const [discovering, setDiscovering] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<DiscoverIdentityGroupsResponse | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<DetailedIdpSyncResult | null>(null);
  const [dryRunDrawerOpen, setDryRunDrawerOpen] = useState(false);

  // Add / Edit Mapping Drawer & Inline Delete Confirm (ACC-04)
  const [mappingDrawerOpen, setMappingDrawerOpen] = useState(false);
  const [editingMapping, setEditingMapping] = useState<IdpGroupMapping | null>(null);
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
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<UserNode | null>(null);

  // RBAC: IdP Config, Group Mappings, Sync & Partner Federation writes require org_admin (ACC-06)
  const canManageIdentity = !userRole || userRole === 'org_admin';
  const canManagePartners = canManageIdentity;
  const [selectedSnippetPartnerId, setSelectedSnippetPartnerId] = useState('');
  const [snippetTab, setSnippetTab] = useState<'handoff' | 'sso'>('handoff');
  const [copiedPartnerSnippet, setCopiedPartnerSnippet] = useState(false);
  const [partnerDrawerOpen, setPartnerDrawerOpen] = useState(false);
  const [editingPartner, setEditingPartner] = useState<PartnerFederationConfig | null>(null);
  const [partnerIdInput, setPartnerIdInput] = useState('');
  const [partnerName, setPartnerName] = useState('');
  const [partnerEnabled, setPartnerEnabled] = useState(true);
  const [partnerIssuer, setPartnerIssuer] = useState('');
  const [partnerAudience, setPartnerAudience] = useState('agy-budget-gateway');
  const [partnerVerificationMethod, setPartnerVerificationMethod] =
    useState<PartnerVerificationMethod>('jwks_url');
  const [partnerJwksUrl, setPartnerJwksUrl] = useState('');
  const [partnerPublicKeyPem, setPartnerPublicKeyPem] = useState('');
  const [partnerSecretEnvVar, setPartnerSecretEnvVar] = useState('');
  const [partnerCitizenIdClaim, setPartnerCitizenIdClaim] = useState('pid');
  const [partnerEmailDomainFallback, setPartnerEmailDomainFallback] =
    useState('citizen.gov.local');
  const [partnerDefaultTeamId, setPartnerDefaultTeamId] = useState('');
  const [partnerAllowedTeamIds, setPartnerAllowedTeamIds] = useState<string[]>([]);
  const [partnerAllowAutoProvision, setPartnerAllowAutoProvision] = useState(true);
  const [partnerMonthlyUsd, setPartnerMonthlyUsd] = useState('10');
  const [partnerDailyUsd, setPartnerDailyUsd] = useState('2');
  const [partnerMaxParallel, setPartnerMaxParallel] = useState('2');
  const [savingPartner, setSavingPartner] = useState(false);
  const [partnerError, setPartnerError] = useState<string | null>(null);
  const [confirmDeletePartnerId, setConfirmDeletePartnerId] = useState<string | null>(null);
  const [deletingPartnerId, setDeletingPartnerId] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedUserSearch(userSearch.trim());
      setUserPage(1);
    }, 200);
    return () => window.clearTimeout(t);
  }, [userSearch]);

  const loadUsersPage = useCallback(async () => {
    try {
      const res = await getPaginatedUsers({
        q: debouncedUserSearch || undefined,
        page: userPage,
        pageSize: userPageSize,
        sortBy: 'spend_desc',
      });
      setUsersRes(res);
    } catch {
      // keep previous page if transient
    }
  }, [debouncedUserSearch, userPage, userPageSize]);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [cfg, maps, h, partnerList] = await Promise.all([
        getIdpConfig(),
        getIdpMappings(),
        getHierarchy({ includeUsers: false }),
        getPartnerConfigs().catch(() => []),
      ]);
      setConfig(cfg);
      setActiveProvider(cfg.activeProvider);
      setEntraTenantId(cfg.entraTenantId);
      setEntraClientId(cfg.entraClientId);
      setEntraIssuerUrl(cfg.entraIssuerUrl);
      setGcpClientId(cfg.gcpClientId);
      setGcpDomain(cfg.gcpDomain);
      setGcpCustomerId(cfg.gcpCustomerId ?? '');
      setOidcIssuerUrl(cfg.oidcIssuerUrl ?? '');
      setOidcClientId(cfg.oidcClientId ?? '');
      setOidcGroupsClaim(cfg.oidcGroupsClaim || 'groups');
      setOidcScopes(cfg.oidcScopes || 'openid email profile');
      setOidcAcrValues(cfg.oidcAcrValues ?? '');
      setOidcCitizenIdClaim(cfg.oidcCitizenIdClaim ?? '');
      setUnmappedUserPolicy(cfg.unmappedUserPolicy ?? 'deny');
      setDefaultTeamId(cfg.defaultTeamId ?? '');
      setAllowLocalSelfRegistration(Boolean(cfg.allowLocalSelfRegistration));
      setBootstrapAdminRetired(Boolean(cfg.bootstrapAdminRetired));
      setSyncIntervalMinutes(String(cfg.syncIntervalMinutes));
      setAutoOffboardEnabled(cfg.autoOffboardEnabled);
      setMappings(maps);
      setPartners(partnerList);
      setSelectedSnippetPartnerId((prev) =>
        prev && partnerList.some((p) => p.partnerId === prev)
          ? prev
          : (partnerList[0]?.partnerId ?? ''),
      );
      setHierarchy(h);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Identity & Access settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  useEffect(() => {
    void loadUsersPage();
  }, [loadUsersPage]);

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

  const discoveredGroups: DiscoveredIdpGroup[] = discoverResult?.groups ?? [];

  async function handleSaveIdpConfig(e: React.FormEvent) {
    e.preventDefault();
    setSavingConfig(true);
    try {
      const updated = await updateIdpConfig({
        activeProvider,
        entraTenantId: entraTenantId.trim(),
        entraClientId: entraClientId.trim(),
        entraIssuerUrl: entraIssuerUrl.trim(),
        gcpClientId: gcpClientId.trim(),
        gcpDomain: gcpDomain.trim(),
        gcpCustomerId: gcpCustomerId.trim(),
        oidcIssuerUrl: oidcIssuerUrl.trim(),
        oidcClientId: oidcClientId.trim(),
        oidcGroupsClaim: oidcGroupsClaim.trim() || 'groups',
        oidcScopes: oidcScopes.trim() || 'openid email profile',
        oidcAcrValues: oidcAcrValues.trim(),
        oidcCitizenIdClaim: oidcCitizenIdClaim.trim(),
        unmappedUserPolicy,
        defaultTeamId: defaultTeamId || null,
        allowLocalSelfRegistration,
        bootstrapAdminRetired,
        syncIntervalMinutes: Math.max(5, Math.round(Number(syncIntervalMinutes) || 15)),
        autoOffboardEnabled,
      });
      setConfig(updated);
      pushToast({
        variant: 'success',
        title: 'IdP configuration updated',
        description: `Active identity provider set to ${formatIdpProviderLabel(activeProvider)}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Save failed',
        description: err instanceof Error ? err.message : 'Unable to save IdP configuration',
      });
    } finally {
      setSavingConfig(false);
    }
  }

  function handleApplyThaiIdPreset() {
    setActiveProvider('generic_oidc');
    setOidcScopes('openid pid given_name family_name email');
    setOidcCitizenIdClaim('pid');
    setUnmappedUserPolicy('jit_default_team');
    pushToast({
      variant: 'success',
      title: 'Applied ThaID / National Digital ID OIDC preset',
      description:
        'Pre-filled scopes ("openid pid given_name family_name email") and citizen claim ("pid"). Enter your DOPA ThaID or DGA Digital ID Issuer URL & Client ID, then click Save.',
    });
  }

  function openPartnerDrawer(existing?: PartnerFederationConfig) {
    setPartnerError(null);
    if (existing) {
      setEditingPartner(existing);
      setPartnerIdInput(existing.partnerId);
      setPartnerName(existing.name);
      setPartnerEnabled(existing.enabled);
      setPartnerIssuer(existing.issuer);
      setPartnerAudience(existing.audience);
      setPartnerVerificationMethod(existing.verificationMethod);
      setPartnerJwksUrl(existing.jwksUrl ?? '');
      setPartnerPublicKeyPem(existing.publicKeyPem ?? '');
      setPartnerSecretEnvVar(existing.secretEnvVar ?? '');
      setPartnerCitizenIdClaim(existing.citizenIdClaim || 'pid');
      setPartnerEmailDomainFallback(existing.emailDomainFallback || 'citizen.gov.local');
      setPartnerDefaultTeamId(existing.defaultTeamId ?? '');
      setPartnerAllowedTeamIds([...(existing.allowedTeamIds ?? [])]);
      setPartnerAllowAutoProvision(existing.allowAutoProvision);
      setPartnerMonthlyUsd(String(existing.defaultMonthlyUsdLimit));
      setPartnerDailyUsd(String(existing.defaultDailyUsdLimit));
      setPartnerMaxParallel(String(existing.maxParallelRequests));
    } else {
      setEditingPartner(null);
      setPartnerIdInput('');
      setPartnerName('');
      setPartnerEnabled(true);
      setPartnerIssuer('');
      setPartnerAudience('agy-budget-gateway');
      setPartnerVerificationMethod('jwks_url');
      setPartnerJwksUrl('');
      setPartnerPublicKeyPem('');
      setPartnerSecretEnvVar('');
      setPartnerCitizenIdClaim('pid');
      setPartnerEmailDomainFallback('citizen.gov.local');
      setPartnerDefaultTeamId(defaultTeamId || allTeamsFlat[0]?.teamId || '');
      setPartnerAllowedTeamIds([]);
      setPartnerAllowAutoProvision(true);
      setPartnerMonthlyUsd('10');
      setPartnerDailyUsd('2');
      setPartnerMaxParallel('2');
    }
    setPartnerDrawerOpen(true);
  }

  async function handleSavePartner(e: React.FormEvent) {
    e.preventDefault();
    setPartnerError(null);

    if (partnerVerificationMethod === 'jwks_url' && !partnerJwksUrl.trim()) {
      setPartnerError('HTTPS JWKS URL is required when Verification Method is JWKS URL.');
      return;
    }
    if (partnerVerificationMethod === 'public_key_pem' && !partnerPublicKeyPem.trim()) {
      setPartnerError('Public Key PEM is required when Verification Method is Public Key PEM.');
      return;
    }
    if (partnerVerificationMethod === 'hmac_secret' && !partnerSecretEnvVar.trim()) {
      setPartnerError('Secret Env Var name is required when Verification Method is HMAC Secret.');
      return;
    }

    const monthlyLimit = Math.max(0, Number(partnerMonthlyUsd) || 0);
    const dailyLimit = Math.max(0, Number(partnerDailyUsd) || 0);
    const maxParallel = Math.max(1, Math.min(1000, Math.round(Number(partnerMaxParallel) || 2)));

    setSavingPartner(true);
    try {
      const commonFields = {
        name: partnerName.trim(),
        enabled: partnerEnabled,
        issuer: partnerIssuer.trim(),
        audience: partnerAudience.trim() || 'agy-budget-gateway',
        verificationMethod: partnerVerificationMethod,
        jwksUrl: partnerVerificationMethod === 'jwks_url' ? partnerJwksUrl.trim() : null,
        publicKeyPem:
          partnerVerificationMethod === 'public_key_pem' ? partnerPublicKeyPem.trim() : null,
        secretEnvVar:
          partnerVerificationMethod === 'hmac_secret' ? partnerSecretEnvVar.trim() : null,
        citizenIdClaim: partnerCitizenIdClaim.trim() || 'pid',
        emailDomainFallback: partnerEmailDomainFallback.trim() || 'citizen.gov.local',
        defaultTeamId: partnerDefaultTeamId.trim() || null,
        allowedTeamIds: partnerAllowedTeamIds,
        allowAutoProvision: partnerAllowAutoProvision,
        defaultMonthlyUsdLimit: monthlyLimit,
        defaultDailyUsdLimit: dailyLimit,
        maxParallelRequests: maxParallel,
      };

      const saved = editingPartner
        ? await updatePartnerConfig(editingPartner.partnerId, commonFields)
        : await createPartnerConfig({
            ...(partnerIdInput.trim() ? { partnerId: partnerIdInput.trim() } : {}),
            ...commonFields,
          });

      setPartnerDrawerOpen(false);
      setSelectedSnippetPartnerId(saved.partnerId);
      pushToast({
        variant: 'success',
        title: editingPartner
          ? `Updated partner "${saved.name}"`
          : `Added trusted partner "${saved.name}"`,
        description: `Issuer ${saved.issuer} (${verificationMethodLabel(saved.verificationMethod)}) is ready for seamless handoff.`,
      });
      await loadData(true);
    } catch (err) {
      setPartnerError(err instanceof Error ? err.message : 'Unable to save partner federation');
    } finally {
      setSavingPartner(false);
    }
  }

  async function handleDeletePartner(partner: PartnerFederationConfig) {
    setDeletingPartnerId(partner.partnerId);
    try {
      await deletePartnerConfig(partner.partnerId);
      setConfirmDeletePartnerId(null);
      pushToast({
        variant: 'info',
        title: `Removed trusted partner "${partner.name}"`,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete partner federation',
      });
    } finally {
      setDeletingPartnerId(null);
    }
  }

  async function handleDiscoverGroups() {
    setDiscovering(true);
    try {
      const res = await discoverIdentityGroups();
      setDiscoverResult(res);
      pushToast({
        variant: res.warning || res.actionRequired ? 'warning' : 'success',
        title:
          res.groups.length > 0
            ? `Discovered ${res.groups.length} live IdP group(s)`
            : `Group discovery finished (${formatSyncModeLabel(res.syncMode)})`,
        description:
          res.warning ??
          `Click any discovered group below to prefill a mapping rule.`,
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

  async function handleRunSync(dryRun = false) {
    if (!canManageIdentity) return;
    setSyncing(true);
    try {
      const res = (await runIdpSync({ dryRun })) as DetailedIdpSyncResult;
      setLastSyncResult(res);
      if (dryRun) {
        setDryRunDrawerOpen(true);
      }
      pushToast({
        variant: res.actionRequired || res.warning || res.offboardSkippedReason ? 'warning' : 'success',
        title: dryRun
          ? 'Dry-run sync preview ready (no changes written)'
          : res.syncMode === 'directory_api_live'
            ? 'Live directory sync completed'
            : `Directory sync finished (${formatSyncModeLabel(res.syncMode)})`,
        description: dryRun
          ? `Planned: ${res.plannedCreates ?? 0} create · ${res.plannedUpdates ?? 0} update · ${res.plannedOffboards ?? 0} offboard.`
          : `${res.groupsDiscovered} groups · ${res.usersCreated} created · ${res.usersUpdated} updated · ${res.usersOffboarded} offboarded · ${res.keysRevoked} key(s) revoked.`,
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
      setSyncing(false);
    }
  }

  function openMappingDrawerWithGroup(group?: DiscoveredIdpGroup) {
    setEditingMapping(null);
    setMapProvider(group?.provider ?? activeProvider);
    setMapGroupId(group?.groupId ?? '');
    setMapGroupName(group?.displayName ?? '');
    setMapRole('developer');
    setMapPriority('100');
    setMappingError(null);
    setMappingDrawerOpen(true);
  }

  function openEditMappingDrawer(mapping: IdpGroupMapping) {
    setEditingMapping(mapping);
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
      if (editingMapping) {
        await updateIdpMapping(editingMapping.mappingId, {
          idpGroupName: mapGroupName.trim(),
          buId: mapBuId,
          teamId: mapTeamId,
          assignedRole: mapRole,
          priority: Math.max(1, Math.min(1000, Math.round(Number(mapPriority) || 100))),
        });
        pushToast({
          variant: 'success',
          title: `Updated mapping "${mapGroupName.trim()}"`,
          description: 'Updated team, role, and priority rules for subsequent logins and syncs.',
        });
      } else {
        await createIdpMapping({
          idpProvider: mapProvider,
          idpGroupId: mapGroupId.trim(),
          idpGroupName: mapGroupName.trim(),
          orgId: primaryOrg.orgId,
          buId: mapBuId,
          teamId: mapTeamId,
          assignedRole: mapRole,
          priority: Math.max(1, Math.min(1000, Math.round(Number(mapPriority) || 100))),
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
        description: `${res.revokedKeysCount} active virtual key(s) immediately invalidated (HTTP 401 on next call).`,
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

  if (loading && !config) return <LoadingLedger rows={6} />;
  if (error && !config) return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  if (!config) return null;

  const syncIsFullyHealthy =
    lastSyncResult?.syncMode === 'directory_api_live' &&
    !lastSyncResult.warning &&
    !lastSyncResult.actionRequired;

  return (
    <div className="space-y-6" data-testid="identity-page">
      {/* SECTION 1: Pluggable IdP Configuration */}
      <section className="ledger-surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h2 className="text-[15px] font-semibold text-ink-primary">
              Pluggable Enterprise Identity Provider (OIDC &amp; Live Directory Sync)
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Configure Google Cloud Identity, Microsoft Entra ID, Generic OIDC, or Standalone Local
              authentication, plus unmapped-user policy and automated offboarding.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-[11px] text-ink-muted">
              Last sync: {formatRelativeTime(config.lastSyncAt)}
            </span>
            {canManageIdentity ? (
              <>
                <button
                  type="button"
                  id="btn-discover-idp-groups"
                  data-testid="btn-discover-idp-groups"
                  disabled={discovering}
                  onClick={() => void handleDiscoverGroups()}
                  className="ledger-btn-secondary"
                >
                  <Search className={`h-3.5 w-3.5 ${discovering ? 'animate-pulse' : ''}`} />
                  {discovering ? 'Discovering Groups…' : 'Discover Live Groups'}
                </button>
                <button
                  type="button"
                  id="btn-dryrun-idp-sync"
                  data-testid="btn-dryrun-idp-sync"
                  disabled={syncing}
                  onClick={() => void handleRunSync(true)}
                  className="ledger-btn-secondary"
                >
                  Preview Sync (Dry Run)
                </button>
                <button
                  type="button"
                  id="btn-run-idp-sync"
                  data-testid="btn-run-idp-sync"
                  disabled={syncing}
                  onClick={() => void handleRunSync(false)}
                  className="ledger-btn-secondary"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                  {syncing ? 'Syncing Directory…' : 'Run Directory Sync Now'}
                </button>
              </>
            ) : (
              <StatusTag label="MANAGED BY ORG ADMINS" tone="neutral" mono />
            )}
          </div>
        </div>

        {!canManageIdentity ? (
          <div
            data-testid="identity-bu-admin-readonly-note"
            className="mt-4 rounded-lg border border-line bg-paper px-4 py-2.5 text-xs text-mid"
          >
            <strong className="font-semibold text-ink">Read-only view:</strong> Platform-wide
            Identity Provider configuration, directory sync, and group mappings are managed by org
            admins. You can still offboard or revoke keys for users in your Business Unit below.
          </div>
        ) : null}

        {/* Honest Directory Sync Status Banner */}
        {lastSyncResult ? (
          <div
            data-testid="idp-sync-banner"
            className={`mt-4 space-y-2 rounded-lg border px-4 py-3 text-xs ${
              syncIsFullyHealthy
                ? 'border-status-healthy-border bg-status-healthy-bg/70'
                : lastSyncResult.syncMode === 'standalone_local' &&
                    !lastSyncResult.warning &&
                    !lastSyncResult.actionRequired
                  ? 'border-border bg-surface-subtle/60'
                  : 'border-status-alert-border bg-status-alert-bg/65'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {syncIsFullyHealthy ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0 text-status-alert" />
                )}
                <span className="font-semibold text-ink-primary">
                  {lastSyncResult.dryRun ? 'Dry-run preview' : 'Directory sync'} (
                  {formatIdpProviderLabel(lastSyncResult.provider)}) at{' '}
                  {formatDateTime(lastSyncResult.syncedAt)}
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
                <span className="font-mono-tabular text-ink-primary">
                  {lastSyncResult.dryRun
                    ? `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.plannedCreates ?? 0} to create · ${lastSyncResult.plannedUpdates ?? 0} to update · ${lastSyncResult.plannedOffboards ?? 0} to offboard`
                    : `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.usersChecked} checked · ${lastSyncResult.usersCreated} created · ${lastSyncResult.usersUpdated} updated · ${lastSyncResult.usersOffboarded} offboarded · ${lastSyncResult.keysRevoked} keys revoked`}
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

            {lastSyncResult.truncated ? (
              <p className="font-medium text-status-alert">
                Membership list hit pagination ceiling — automatic offboarding was paused to prevent
                false revocations.
              </p>
            ) : null}
            {lastSyncResult.offboardSkippedReason ? (
              <p className="text-status-alert">
                <strong className="font-semibold">Offboarding safety guard:</strong>{' '}
                {lastSyncResult.offboardSkippedReason}
              </p>
            ) : null}
            {lastSyncResult.warning ? (
              <p className="text-ink-primary">{lastSyncResult.warning}</p>
            ) : null}
            {lastSyncResult.actionRequired ? (
              <p className="leading-relaxed text-ink-secondary">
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
            className={`mt-4 space-y-2.5 rounded-lg border px-4 py-3 text-xs ${
              discoverResult.syncMode === 'directory_api_live' && !discoverResult.warning
                ? 'border-status-healthy-border bg-status-healthy-bg/55'
                : discoverResult.warning || discoverResult.actionRequired
                  ? 'border-status-alert-border bg-status-alert-bg/55'
                  : 'border-border bg-surface-subtle/50'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink-primary">
                  Group Discovery ({formatIdpProviderLabel(discoverResult.provider)})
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
                  label={`${discoverResult.groups.length} GROUPS FOUND`}
                  tone={discoverResult.groups.length > 0 ? 'cobalt' : 'neutral'}
                  mono
                />
              </div>
              {discoverResult.controlPlaneServiceAccountEmail ? (
                <span className="font-mono-tabular text-[11px] text-ink-muted">
                  SA: {discoverResult.controlPlaneServiceAccountEmail}
                </span>
              ) : null}
            </div>

            {discoverResult.warning ? (
              <p className="text-ink-primary">{discoverResult.warning}</p>
            ) : null}
            {discoverResult.actionRequired ? (
              <p className="leading-relaxed text-ink-secondary">
                <strong className="font-semibold text-status-alert">Action Required:</strong>{' '}
                {discoverResult.actionRequired}
              </p>
            ) : null}

            {discoverResult.groups.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {discoverResult.groups.map((g) => (
                  <button
                    key={g.groupId}
                    type="button"
                    onClick={() => openMappingDrawerWithGroup(g)}
                    className="inline-flex items-center gap-1.5 rounded border border-border bg-surface px-2.5 py-1 text-[11px] transition-colors hover:border-accent hover:bg-accent-subtle/50"
                  >
                    <Plus className="h-3 w-3 text-accent" />
                    <span className="font-medium text-ink-primary">{g.displayName}</span>
                    <code className="font-mono-tabular text-[10px] text-ink-muted">
                      {g.groupId}
                    </code>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <form onSubmit={handleSaveIdpConfig} className="mt-5 space-y-5">
          <fieldset disabled={!canManageIdentity} className="space-y-5 disabled:opacity-85">
          {/* Provider Switch (4 Providers) */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <span className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Active Primary Provider
              </span>
              <div
                role="radiogroup"
                aria-label="Primary identity provider"
                className="inline-flex flex-wrap rounded-lg border border-border bg-surface-subtle p-0.5"
              >
                {(
                  [
                    { id: 'gcp_cloud_identity' as IdpProvider, label: 'Google Cloud Identity' },
                    { id: 'entra_id' as IdpProvider, label: 'Microsoft Entra ID' },
                    { id: 'generic_oidc' as IdpProvider, label: 'Generic OIDC' },
                    { id: 'standalone_local' as IdpProvider, label: 'Standalone Local' },
                  ] as const
                ).map((opt) => {
                  const selected =
                    opt.id === 'standalone_local'
                      ? isStandaloneProvider(activeProvider)
                      : activeProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      id={`idp-select-${opt.id}`}
                      data-testid={`idp-select-${opt.id}`}
                      onClick={() => setActiveProvider(opt.id)}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        selected
                          ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                          : 'text-ink-secondary hover:text-ink-primary'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-xs font-medium text-ink-primary">
              <input
                id="idp-auto-offboard"
                data-testid="idp-auto-offboard"
                type="checkbox"
                checked={autoOffboardEnabled}
                onChange={(e) => setAutoOffboardEnabled(e.target.checked)}
                className="h-4 w-4 accent-accent"
              />
              Auto-Offboard &amp; revoke keys on group removal
            </label>
          </div>

          <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
            {/* Google Cloud Identity Fields */}
            <div className="space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">Google Cloud Identity</h3>
                {activeProvider === 'gcp_cloud_identity' ? (
                  <StatusTag label="PRIMARY" tone="healthy" mono />
                ) : (
                  <StatusTag label="STANDBY" tone="neutral" mono />
                )}
              </div>
              <div>
                <label htmlFor="gcp-domain" className="ledger-label">
                  Workspace / Cloud Identity Domain
                </label>
                <input
                  id="gcp-domain"
                  type="text"
                  placeholder="company.example.com"
                  value={gcpDomain}
                  onChange={(e) => setGcpDomain(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="gcp-customer-id" className="ledger-label">
                  Directory Customer ID
                </label>
                <input
                  id="gcp-customer-id"
                  data-testid="identity-gcp-customer-id"
                  type="text"
                  placeholder="C01234567"
                  value={gcpCustomerId}
                  onChange={(e) => setGcpCustomerId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="gcp-client" className="ledger-label">
                  OAuth 2.0 Client ID
                </label>
                <input
                  id="gcp-client"
                  type="text"
                  placeholder="123456789012-abc.apps.googleusercontent.com"
                  value={gcpClientId}
                  onChange={(e) => setGcpClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Optional — required only for direct OIDC browser SSO.
                </p>
              </div>
            </div>

            {/* Microsoft Entra ID Fields */}
            <div className="space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">Microsoft Entra ID</h3>
                {activeProvider === 'entra_id' ? (
                  <StatusTag label="PRIMARY" tone="healthy" mono />
                ) : (
                  <StatusTag label="STANDBY" tone="neutral" mono />
                )}
              </div>
              <div>
                <label htmlFor="entra-tenant" className="ledger-label">
                  Tenant ID
                </label>
                <input
                  id="entra-tenant"
                  type="text"
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={entraTenantId}
                  onChange={(e) => setEntraTenantId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="entra-client" className="ledger-label">
                  Application Client ID
                </label>
                <input
                  id="entra-client"
                  type="text"
                  placeholder="11111111-1111-1111-1111-111111111111"
                  value={entraClientId}
                  onChange={(e) => setEntraClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="entra-issuer" className="ledger-label">
                  OIDC Issuer URL
                </label>
                <input
                  id="entra-issuer"
                  type="url"
                  placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                  value={entraIssuerUrl}
                  onChange={(e) => setEntraIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            {/* Generic OIDC Fields */}
            <div className="space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-ink-primary">
                  Generic OIDC (ThaID / Okta / Ping / Keycloak)
                </h3>
                <div className="flex items-center gap-1.5">
                  {canManageIdentity ? (
                    <button
                      type="button"
                      id="btn-apply-thaid-preset"
                      data-testid="btn-apply-thaid-preset"
                      onClick={handleApplyThaiIdPreset}
                      className="inline-flex items-center gap-1 rounded-md border border-accent-border bg-accent-subtle/70 px-2 py-1 text-[11px] font-medium text-blue-5 transition-colors hover:bg-blue-1"
                    >
                      <Sparkles className="h-3 w-3" strokeWidth={1.75} />
                      Apply ThaID / National Digital ID OIDC Preset
                    </button>
                  ) : null}
                  {activeProvider === 'generic_oidc' ? (
                    <StatusTag label="PRIMARY" tone="healthy" mono />
                  ) : (
                    <StatusTag label="STANDBY" tone="neutral" mono />
                  )}
                </div>
              </div>
              <div>
                <label htmlFor="generic-oidc-issuer" className="ledger-label">
                  OIDC Issuer URL
                </label>
                <input
                  id="generic-oidc-issuer"
                  data-testid="identity-oidc-issuer"
                  type="url"
                  placeholder="https://imauth.bora.dopa.go.th or https://idp.agency.go.th"
                  value={oidcIssuerUrl}
                  onChange={(e) => setOidcIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  HTTPS issuer URL serving OIDC discovery metadata (DOPA ThaID, DGA Digital ID, or enterprise IdP).
                </p>
              </div>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="generic-oidc-client" className="ledger-label">
                    OIDC Client ID
                  </label>
                  <input
                    id="generic-oidc-client"
                    data-testid="identity-oidc-client"
                    type="text"
                    placeholder="0oa1bcdef234567890"
                    value={oidcClientId}
                    onChange={(e) => setOidcClientId(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="generic-oidc-groups-claim" className="ledger-label">
                    Groups Claim Name
                  </label>
                  <input
                    id="generic-oidc-groups-claim"
                    data-testid="identity-oidc-groups-claim"
                    type="text"
                    placeholder="groups"
                    value={oidcGroupsClaim}
                    onChange={(e) => setOidcGroupsClaim(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label htmlFor="generic-oidc-scopes" className="ledger-label">
                    OIDC Scopes
                  </label>
                  <input
                    id="generic-oidc-scopes"
                    data-testid="identity-oidc-scopes"
                    type="text"
                    placeholder="openid pid given_name family_name email"
                    value={oidcScopes}
                    onChange={(e) => setOidcScopes(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div>
                  <label htmlFor="generic-oidc-citizen-claim" className="ledger-label">
                    Citizen ID Claim
                  </label>
                  <input
                    id="generic-oidc-citizen-claim"
                    data-testid="identity-oidc-citizen-claim"
                    type="text"
                    placeholder="pid"
                    value={oidcCitizenIdClaim}
                    onChange={(e) => setOidcCitizenIdClaim(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="generic-oidc-acr" className="ledger-label">
                  ACR Values (Optional · DOPA ThaID / DGA IAL Level)
                </label>
                <input
                  id="generic-oidc-acr"
                  data-testid="identity-oidc-acr"
                  type="text"
                  placeholder="e.g. ial2.3"
                  value={oidcAcrValues}
                  onChange={(e) => setOidcAcrValues(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  For DOPA ThaID / DGA Digital ID, the <code className="font-mono-tabular">pid</code> claim is checked in both ID tokens and <code className="font-mono-tabular">userinfo_endpoint</code>, then hashed with HMAC-SHA256 (<code className="font-mono-tabular">citizenIdHash</code>) so raw national IDs are never persisted.
                </p>
              </div>
            </div>

            {/* Authorization Policy, Default Team & Sync Controls */}
            <div className="space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">
                  Access Policy, Default Team &amp; Sync Cadence
                </h3>
                {isStandaloneProvider(activeProvider) ? (
                  <StatusTag label="STANDALONE LOCAL" tone="cobalt" mono />
                ) : null}
              </div>

              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="idp-unmapped-policy" className="ledger-label">
                    Unmapped User Policy
                  </label>
                  <select
                    id="idp-unmapped-policy"
                    data-testid="identity-unmapped-policy"
                    value={unmappedUserPolicy}
                    onChange={(e) => setUnmappedUserPolicy(e.target.value as UnmappedUserPolicy)}
                    className="ledger-input"
                  >
                    <option value="deny">Strict: Deny unmapped users</option>
                    <option value="jit_default_team">JIT Auto-Enroll into Default Team</option>
                  </select>
                  <p className="ledger-hint">Applies to SSO/IAP users outside mapped groups.</p>
                </div>

                <div>
                  <label htmlFor="idp-default-team" className="ledger-label">
                    Default Fallback Team
                  </label>
                  <select
                    id="idp-default-team"
                    data-testid="identity-default-team"
                    value={defaultTeamId}
                    onChange={(e) => setDefaultTeamId(e.target.value)}
                    className="ledger-input"
                  >
                    <option value="">— Auto-select first active team —</option>
                    {allTeamsFlat.map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.name} ({t.buName})
                      </option>
                    ))}
                  </select>
                  <p className="ledger-hint">Used for JIT enrollment or self-registration.</p>
                </div>
              </div>

              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="idp-sync-interval" className="ledger-label">
                    Sync Interval (Minutes)
                  </label>
                  <input
                    id="idp-sync-interval"
                    type="number"
                    min="5"
                    max="1440"
                    value={syncIntervalMinutes}
                    onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>

                <div className="flex min-h-[2.25rem] items-center pt-5">
                  {isStandaloneProvider(activeProvider) ? (
                    <label className="flex items-center gap-2 text-xs font-medium text-ink-primary">
                      <input
                        id="idp-allow-local-reg"
                        type="checkbox"
                        checked={allowLocalSelfRegistration}
                        onChange={(e) => setAllowLocalSelfRegistration(e.target.checked)}
                        className="h-3.5 w-3.5 accent-accent"
                      />
                      Allow developer self-registration
                    </label>
                  ) : (
                    <label className="flex items-center gap-2 text-xs font-medium text-ink-primary">
                      <input
                        id="idp-retire-bootstrap"
                        type="checkbox"
                        checked={bootstrapAdminRetired}
                        onChange={(e) => setBootstrapAdminRetired(e.target.checked)}
                        className="h-3.5 w-3.5 accent-accent"
                      />
                      Retire local bootstrap admin password
                    </label>
                  )}
                </div>
              </div>
            </div>
          </div>

          </fieldset>

          {canManageIdentity ? (
            <div className="flex justify-end">
              <button
                type="submit"
                id="btn-save-idp-config"
                data-testid="btn-save-idp-config"
                disabled={savingConfig}
                className="ledger-btn-primary"
              >
                <Save className="h-3.5 w-3.5" />
                {savingConfig ? 'Saving Config…' : 'Save IdP Configuration'}
              </button>
            </div>
          ) : null}
        </form>
      </section>

      {/* SECTION 1B: Third-Party Citizen Portal Federation (ThaID Seamless Handoff) */}
      {(() => {
        const snippetPartner =
          partners.find((p) => p.partnerId === selectedSnippetPartnerId) ?? partners[0] ?? null;
        const snippetPartnerId = snippetPartner?.partnerId ?? 'thaid-agency-portal';
        const snippetIssuer = snippetPartner?.issuer ?? 'https://portal.agency.go.th';
        const snippetAudience = snippetPartner?.audience ?? 'agy-budget-gateway';
        const snippetClaim = snippetPartner?.citizenIdClaim ?? 'pid';
        const cpBase = (
          capabilities?.setupBaseUrl?.replace(/\/api\/v1\/setup\/?$/, '') ||
          (typeof window !== 'undefined' ? window.location.origin : 'https://ai-portal.agency.go.th')
        ).replace(/\/+$/, '');

        const handoffSnippet = `// 1. Agency backend signs a short-lived JWT (exp - iat <= 300s, unique jti)
//    after verifying the citizen via ThaID (zero second ThaID login):
// Payload: {
//   "iss": "${snippetIssuer}",
//   "aud": "${snippetAudience}",
//   "iat": <unix_now>, "exp": <unix_now + 120>, "jti": "<uuid-v4>",
//   "${snippetClaim}": "<citizen-pid>", "name": "<citizen-name>", "email": "<optional-email>"
// }

// 2. Agency backend calls Control Plane backchannel handoff (server-to-server):
const res = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${snippetPartnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await res.json();
// Returns: {
//   bootstrapCode, expiresAt, primaryDistributionChannel, pipeToShellAllowed,
//   deepLinks: { antigravityIde, desktopApp },
//   downloads: { vsixUrl, macosPkgUrl, windowsMsiUrl, linuxDebUrl, linuxRpmUrl, checksumsUrl, manifestUrl },
//   ssoLaunchUrl, // Safe 60s single-use opaque ?code=sso_... redirect URL (zero JWT in URL)
//   ssoCode
// }

// 3. Render 1-click zero-terminal buttons in your citizen portal:
//    Primary: <a href={handoff.deepLinks.antigravityIde}>Open in Antigravity</a>
//    Desktop: <a href={handoff.deepLinks.desktopApp}>Connect Desktop App</a>
//    Open My Workspace: <a href={handoff.ssoLaunchUrl}>Open AI Quota Portal</a>
//    First-time install (.vsix): <a href={handoff.downloads.vsixUrl}>Download Extension (.vsix)</a>`;

        const ssoRedirectSnippet = `// Safe 2-Step Seamless Browser SSO (ACC-08 — zero JWT / pid in URLs or logs):
// Step 1 (Server-to-server): Call POST /api/v1/auth/partner/handoff with your signed assertion JWT.
const handoffRes = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${snippetPartnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await handoffRes.json();

// Step 2 (Browser redirect): Redirect the citizen to handoff.ssoLaunchUrl
// (uses an atomic 60-second single-use opaque ?code=sso_... token — NEVER puts the JWT in a query string):
// Example: ${cpBase}/api/v1/auth/partner/sso?code=<handoff.ssoCode>
return response.redirect(302, handoff.ssoLaunchUrl);

// Optional: append &enrollmentId=<id> to handoff.ssoLaunchUrl to land directly on Device Approval.`;

        const activeSnippet = snippetTab === 'handoff' ? handoffSnippet : ssoRedirectSnippet;

        return (
          <section
            data-testid="partner-federation-section"
            className="ledger-surface overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div>
                <div className="flex items-center gap-2">
                  <Globe className="h-4 w-4 text-plot" strokeWidth={1.75} />
                  <h2 className="text-[14.5px] font-semibold text-ink">
                    Third-Party Citizen Portal Federation (ThaID Seamless Handoff)
                  </h2>
                </div>
                <p className="mt-0.5 text-xs text-mid">
                  Trust signed short-lived assertions from an agency&apos;s existing ThaID portal so
                  citizens connect Antigravity with 1-click deep links or open My Workspace with
                  zero second ThaID login.
                </p>
              </div>
              {canManagePartners ? (
                <button
                  type="button"
                  id="btn-add-partner"
                  data-testid="btn-add-partner"
                  onClick={() => openPartnerDrawer()}
                  className="ledger-btn-primary"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Add Trusted Portal
                </button>
              ) : (
                <StatusTag label="ORG ADMIN TO EDIT" tone="neutral" mono />
              )}
            </div>

            {partners.length === 0 ? (
              <EmptyState
                title="No trusted external citizen portals configured"
                description="Register an existing ThaID or government portal issuer to enable 1-click zero-terminal Antigravity handoff and seamless browser SSO."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[880px] border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th">Portal &amp; ID</th>
                      <th className="ledger-th">Issuer &amp; Audience</th>
                      <th className="ledger-th">Verification</th>
                      <th className="ledger-th">Citizen Claim &amp; Cohort</th>
                      <th className="ledger-th">Default Citizen Caps</th>
                      <th className="ledger-th text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {partners.map((p) => {
                      const teamMatch = allTeamsFlat.find((t) => t.teamId === p.defaultTeamId);
                      const isDeleting = confirmDeletePartnerId === p.partnerId;
                      return (
                        <tr
                          key={p.partnerId}
                          data-testid={`partner-row-${p.partnerId}`}
                          className="hover:bg-surface-hover"
                        >
                          <td className="px-3.5 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-ink">{p.name}</span>
                              <StatusTag
                                label={p.enabled ? 'ENABLED' : 'DISABLED'}
                                tone={p.enabled ? 'healthy' : 'neutral'}
                                mono
                              />
                            </div>
                            <p className="font-mono-tabular text-[11px] text-muted">
                              {p.partnerId}
                            </p>
                          </td>
                          <td className="px-3.5 py-3 font-mono-tabular text-[11px]">
                            <p className="max-w-[240px] truncate text-ink" title={p.issuer}>
                              {p.issuer}
                            </p>
                            <p className="text-muted">aud: {p.audience}</p>
                          </td>
                          <td className="px-3.5 py-3">
                            <StatusTag
                              label={verificationMethodLabel(p.verificationMethod)}
                              tone="cobalt"
                            />
                            <p className="mt-1 max-w-[200px] truncate font-mono-tabular text-[10.5px] text-muted">
                              {p.verificationMethod === 'jwks_url'
                                ? p.jwksUrl
                                : p.verificationMethod === 'hmac_secret'
                                  ? p.secretEnvVar
                                  : 'PEM public key configured'}
                            </p>
                          </td>
                          <td className="px-3.5 py-3 text-[11.5px]">
                            <p className="font-mono-tabular text-ink">
                              claim: <strong>{p.citizenIdClaim}</strong>
                            </p>
                            <p className="text-muted">
                              {teamMatch ? `${teamMatch.name} (${teamMatch.buName})` : 'Default active cohort'}
                            </p>
                            {p.allowedTeamIds && p.allowedTeamIds.length > 0 ? (
                              <p className="mt-0.5 font-mono-tabular text-[10.5px] text-plot">
                                Allowlist: {p.allowedTeamIds.length} cohort team
                                {p.allowedTeamIds.length === 1 ? '' : 's'}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3.5 py-3 font-mono-tabular text-[11.5px] text-mid whitespace-nowrap">
                            <p className="text-ink">
                              {formatCurrency(p.defaultMonthlyUsdLimit, 2)}/mo ·{' '}
                              {formatCurrency(p.defaultDailyUsdLimit, 2)}/day
                            </p>
                            <p className="text-[10.5px] text-muted">
                              {p.maxParallelRequests} parallel ·{' '}
                              {p.allowAutoProvision ? 'Auto-provision' : 'Existing only'}
                            </p>
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSelectedSnippetPartnerId(p.partnerId)}
                                title="Preview integration snippet for this partner"
                                className="rounded-md border border-line bg-card p-1.5 text-mid transition-colors hover:border-plot hover:text-plot"
                              >
                                <Code className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              {canManagePartners ? (
                                <>
                                  <button
                                    type="button"
                                    data-testid={`edit-partner-${p.partnerId}`}
                                    onClick={() => openPartnerDrawer(p)}
                                    aria-label={`Edit partner ${p.name}`}
                                    className="rounded-md border border-line bg-card p-1.5 text-mid transition-colors hover:border-plot hover:text-ink"
                                  >
                                    <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  </button>
                                  {isDeleting ? (
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        data-testid={`confirm-delete-partner-${p.partnerId}`}
                                        disabled={deletingPartnerId === p.partnerId}
                                        onClick={() => void handleDeletePartner(p)}
                                        className="rounded-md bg-status-blocked px-2 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                      >
                                        {deletingPartnerId === p.partnerId ? '…' : 'Delete'}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeletePartnerId(null)}
                                        className="rounded-md border border-line bg-card px-1.5 py-1 text-[11px] text-mid hover:bg-well"
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      data-testid={`delete-partner-${p.partnerId}`}
                                      onClick={() => setConfirmDeletePartnerId(p.partnerId)}
                                      aria-label={`Delete partner ${p.name}`}
                                      className="rounded-md border border-line bg-card p-1.5 text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                    </button>
                                  )}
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
            )}

            {/* Live Integration Snippet Box */}
            <div
              data-testid="partner-integration-snippet"
              className="border-t border-line bg-paper p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-ink">
                    Live Integration Snippet
                  </span>
                  <div
                    role="tablist"
                    aria-label="Partner integration snippet mode"
                    className="inline-flex rounded-md border border-line bg-card p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      id="partner-snippet-handoff"
                      role="tab"
                      aria-selected={snippetTab === 'handoff'}
                      onClick={() => setSnippetTab('handoff')}
                      className={`rounded px-2 py-1 font-medium transition-colors ${
                        snippetTab === 'handoff'
                          ? 'bg-well text-ink'
                          : 'text-mid hover:text-ink'
                      }`}
                    >
                      POST /api/v1/auth/partner/handoff
                    </button>
                    <button
                      type="button"
                      id="partner-snippet-sso"
                      role="tab"
                      aria-selected={snippetTab === 'sso'}
                      onClick={() => setSnippetTab('sso')}
                      className={`rounded px-2 py-1 font-medium transition-colors ${
                        snippetTab === 'sso'
                          ? 'bg-well text-ink'
                          : 'text-mid hover:text-ink'
                      }`}
                    >
                      Browser SSO (2-Step ?code=)
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {partners.length > 1 ? (
                    <select
                      aria-label="Select partner for snippet"
                      value={snippetPartnerId}
                      onChange={(e) => setSelectedSnippetPartnerId(e.target.value)}
                      className="ledger-input h-8 w-48 py-1 text-xs"
                    >
                      {partners.map((p) => (
                        <option key={p.partnerId} value={p.partnerId}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <button
                    type="button"
                    id="btn-copy-partner-snippet"
                    data-testid="btn-copy-partner-snippet"
                    onClick={() => {
                      void navigator.clipboard.writeText(activeSnippet);
                      setCopiedPartnerSnippet(true);
                      window.setTimeout(() => setCopiedPartnerSnippet(false), 1800);
                    }}
                    className="ledger-btn-secondary h-8 px-2.5 text-xs"
                  >
                    {copiedPartnerSnippet ? (
                      <Check className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
                    ) : (
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                    )}
                    {copiedPartnerSnippet ? 'Copied' : 'Copy Snippet'}
                  </button>
                </div>
              </div>

              <pre className="mt-3 overflow-x-auto rounded-lg border border-line bg-card p-3.5 font-mono-tabular text-[11.5px] leading-relaxed text-ink">
                {activeSnippet}
              </pre>
            </div>
          </section>
        );
      })()}

      {/* SECTION 2: IdP Group -> BU / Team Mapping Rules */}
      <section className="ledger-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              IdP Group → Business Unit &amp; Team Mapping Rules
            </h2>
            <p className="text-xs text-ink-muted">
              Deterministic priority ordering resolves OIDC group claims and directory sync
              memberships to exact budget hierarchy scopes.
            </p>
          </div>
          {canManageIdentity ? (
            <button
              type="button"
              id="btn-add-mapping"
              data-testid="btn-add-mapping"
              onClick={() => openMappingDrawerWithGroup()}
              className="ledger-btn-primary"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Mapping
            </button>
          ) : (
            <StatusTag label="MANAGED BY ORG ADMINS" tone="neutral" mono />
          )}
        </div>

        {mappings.length === 0 ? (
          <EmptyState
            title="No IdP group mappings configured"
            description="Discover live groups above or create a rule binding a Google Group, Entra ID Security Group, or OIDC group claim to a BU and Team."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Provider</th>
                  <th className="ledger-th">IdP Group Name &amp; Object ID</th>
                  <th className="ledger-th">Target BU / Team</th>
                  <th className="ledger-th">Assigned Role</th>
                  <th className="ledger-th text-right">Priority</th>
                  <th className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {mappings.map((m) => {
                  const mappedTeamInfo = teamLookupById.get(m.teamId);
                  const mappedUserCount = mappedTeamInfo?.userCount ?? 0;
                  const isConfirmingDelete = confirmDeleteMappingId === m.mappingId;

                  return (
                    <tr
                      key={m.mappingId}
                      data-testid={`mapping-row-${m.mappingId}`}
                      className="hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3">
                        <StatusTag
                          label={formatIdpProviderLabel(m.idpProvider)}
                          tone={providerTagTone(m.idpProvider)}
                        />
                      </td>
                      <td className="px-3.5 py-3">
                        <p className="font-semibold text-ink-primary">{m.idpGroupName}</p>
                        <p className="font-mono-tabular text-[11px] text-ink-muted">
                          {m.idpGroupId}
                        </p>
                      </td>
                      <td className="px-3.5 py-3">
                        <div>
                          <span className="font-medium text-ink-primary">
                            {m.buName ?? m.buId}
                          </span>
                          <span className="mx-1.5 text-ink-muted">/</span>
                          <span className="text-ink-secondary">{m.teamName ?? m.teamId}</span>
                        </div>
                        <p className="mt-0.5 font-mono-tabular text-[10.5px] text-ink-muted">
                          {mappedUserCount} user{mappedUserCount === 1 ? '' : 's'} in team
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-ink-secondary">
                        {formatRoleLabel(m.assignedRole)}
                      </td>
                      <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary">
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
                                className="rounded-md bg-status-blocked px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                              >
                                {deletingMappingId === m.mappingId ? 'Deleting…' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                data-testid={`cancel-delete-mapping-${m.mappingId}`}
                                onClick={() => setConfirmDeleteMappingId(null)}
                                className="rounded-md border border-border bg-surface px-2 py-1 text-[11px] text-ink-secondary hover:bg-surface-subtle"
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
                                className="rounded-md border border-border bg-surface p-1.5 text-ink-muted transition-colors hover:border-plot hover:text-ink-primary"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                id={`delete-mapping-${m.mappingId}`}
                                data-testid={`delete-mapping-${m.mappingId}`}
                                onClick={() => setConfirmDeleteMappingId(m.mappingId)}
                                aria-label={`Delete mapping ${m.idpGroupName}`}
                                className="rounded-md border border-border bg-surface p-1.5 text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )
                        ) : (
                          <span className="text-[11px] text-ink-muted">Read-only</span>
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

      {/* SECTION 3: Active User Virtual Keys & Instant Offboarding (Server-Paginated for 1,000+ users) */}
      <section className="ledger-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Active User Keys &amp; Instant Offboarding
            </h2>
            <p className="text-xs text-ink-muted">
              Revoking a user deletes all LiteLLM virtual keys and blocks gateway access within 1
              second.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-ink-muted" />
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="Search users by name or email…"
                className="h-8 w-56 rounded-lg border border-border bg-surface-subtle pr-2.5 pl-8 text-xs text-ink-primary placeholder:text-ink-muted focus:border-accent focus:bg-surface focus:outline-none"
              />
            </div>
            {onOpenPeople ? (
              <button
                type="button"
                onClick={onOpenPeople}
                className="ledger-btn-secondary h-8 px-2.5 text-xs"
              >
                Full People directory
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[840px] border-collapse text-left text-xs">
            <thead>
              <tr>
                <th className="ledger-th">Engineer</th>
                <th className="ledger-th">BU / Team</th>
                <th className="ledger-th">IdP &amp; Active Virtual Keys</th>
                <th className="ledger-th">Status</th>
                <th className="ledger-th text-right">Security Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {(usersRes?.items ?? []).map((user) => (
                <tr
                  key={user.userId}
                  data-testid={`identity-user-${user.userId}`}
                  className="hover:bg-surface-hover"
                >
                  <td className="px-3.5 py-3">
                    <p className="font-semibold text-ink-primary">{user.displayName}</p>
                    <p className="font-mono-tabular text-[11px] text-ink-muted">{user.email}</p>
                  </td>
                  <td className="px-3.5 py-3">
                    <p className="text-ink-primary">{user.buName}</p>
                    <p className="text-[11px] text-ink-muted">{user.teamName}</p>
                  </td>
                  <td className="px-3.5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag
                        label={formatIdpProviderLabel(user.idpProvider)}
                        tone={providerTagTone(user.idpProvider)}
                      />
                      {user.activeKeyCount === 0 ? (
                        <span className="text-ink-muted">0 active keys</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded border border-border bg-surface-subtle px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-ink-primary">
                          <KeyRound className="h-3 w-3 text-accent" />
                          {user.activeKeyCount} active key{user.activeKeyCount === 1 ? '' : 's'}
                        </span>
                      )}
                      <span className="font-mono-tabular text-[10.5px] text-ink-muted">
                        Synced {formatRelativeTime(user.lastIdpSyncAt)}
                      </span>
                    </div>
                  </td>
                  <td className="px-3.5 py-3">
                    <UserStatusTag status={user.userStatus} />
                  </td>
                  <td className="px-3.5 py-3 text-right">
                    <button
                      type="button"
                      id={`btn-revoke-user-${user.userId}`}
                      data-testid={`btn-revoke-user-${user.userId}`}
                      disabled={
                        busyUserId === user.userId ||
                        (user.userStatus === 'offboarded' && user.activeKeyCount === 0)
                      }
                      onClick={() => setConfirmOffboardUser(user)}
                      className="ledger-btn-danger px-2.5 py-1 text-[11.5px]"
                    >
                      <ShieldOff className="h-3.5 w-3.5" />
                      {user.userStatus === 'offboarded'
                        ? 'Offboarded'
                        : 'Offboard & Revoke All Keys'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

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

      {/* Explicit Offboard & Key Revocation Confirmation Modal */}
      {confirmOffboardUser ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm offboard user"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/35 p-4 backdrop-blur-[1px]"
          onClick={() => setConfirmOffboardUser(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-line bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[15.5px] font-semibold text-ink">
              Offboard {confirmOffboardUser.displayName}?
            </h3>
            <p className="mt-1.5 text-[13px] leading-relaxed text-mid">
              This immediately sets{' '}
              <code className="font-mono-tabular text-ink">{confirmOffboardUser.email}</code> to{' '}
              <strong>offboarded</strong>, revokes all active virtual keys ({confirmOffboardUser.activeKeyCount}),
              and blocks future mTLS and key requests across all gateway nodes.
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

      {/* Add / Edit Trusted Partner Federation Drawer */}
      <SlideOverDrawer
        open={partnerDrawerOpen}
        onClose={() => setPartnerDrawerOpen(false)}
        title={
          editingPartner
            ? `Edit Trusted Portal — ${editingPartner.name}`
            : 'Add Trusted Citizen Portal (ThaID Handoff)'
        }
        subtitle="Configure signature verification, citizen claim deduplication, and default cohort budget caps."
        testId="partner-federation-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPartnerDrawerOpen(false)}
              className="ledger-btn-secondary"
              disabled={savingPartner}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="partner-federation-form"
              id="partner-submit-btn"
              data-testid="partner-submit-btn"
              className="ledger-btn-primary"
              disabled={savingPartner}
            >
              {savingPartner
                ? 'Saving…'
                : editingPartner
                  ? 'Save Partner Changes'
                  : 'Create Trusted Portal'}
            </button>
          </>
        }
      >
        <form id="partner-federation-form" onSubmit={handleSavePartner} className="space-y-4">
          {partnerError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {partnerError}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-id-input" className="ledger-label">
                Partner Slug ID {editingPartner ? '(Read-Only)' : '(Optional)'}
              </label>
              <input
                id="partner-id-input"
                data-testid="partner-id-input"
                type="text"
                disabled={Boolean(editingPartner)}
                placeholder="thaid-agency-portal"
                value={partnerIdInput}
                onChange={(e) => setPartnerIdInput(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-name-input" className="ledger-label">
                Portal Display Name
              </label>
              <input
                id="partner-name-input"
                data-testid="partner-name-input"
                type="text"
                required
                placeholder="National Digital Citizen Portal"
                value={partnerName}
                onChange={(e) => setPartnerName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-issuer-input" className="ledger-label">
                JWT Issuer (<code className="font-mono-tabular">iss</code>)
              </label>
              <input
                id="partner-issuer-input"
                data-testid="partner-issuer-input"
                type="text"
                required
                placeholder="https://portal.agency.go.th"
                value={partnerIssuer}
                onChange={(e) => setPartnerIssuer(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-audience-input" className="ledger-label">
                Expected Audience (<code className="font-mono-tabular">aud</code>)
              </label>
              <input
                id="partner-audience-input"
                data-testid="partner-audience-input"
                type="text"
                required
                placeholder="agy-budget-gateway"
                value={partnerAudience}
                onChange={(e) => setPartnerAudience(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label htmlFor="partner-verification-method" className="ledger-label">
              Signature Verification Method
            </label>
            <select
              id="partner-verification-method"
              data-testid="partner-verification-method"
              value={partnerVerificationMethod}
              onChange={(e) =>
                setPartnerVerificationMethod(e.target.value as PartnerVerificationMethod)
              }
              className="ledger-input"
            >
              <option value="jwks_url">JWKS URL (RS256 / ES256 / EdDSA — Recommended)</option>
              <option value="public_key_pem">Static Public Key PEM (Asymmetric)</option>
              <option value="hmac_secret">HMAC Shared Secret (Env / Secret Manager Ref)</option>
            </select>
          </div>

          {partnerVerificationMethod === 'jwks_url' ? (
            <div>
              <label htmlFor="partner-jwks-url" className="ledger-label">
                HTTPS JWKS Endpoint URL
              </label>
              <input
                id="partner-jwks-url"
                data-testid="partner-jwks-url"
                type="url"
                required
                placeholder="https://portal.agency.go.th/.well-known/jwks.json"
                value={partnerJwksUrl}
                onChange={(e) => setPartnerJwksUrl(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Must be a public HTTPS URL (SSRF-guarded).</p>
            </div>
          ) : partnerVerificationMethod === 'public_key_pem' ? (
            <div>
              <label htmlFor="partner-public-key-pem" className="ledger-label">
                Public Key PEM
              </label>
              <textarea
                id="partner-public-key-pem"
                data-testid="partner-public-key-pem"
                rows={4}
                required
                placeholder="-----BEGIN PUBLIC KEY-----&#10;...&#10;-----END PUBLIC KEY-----"
                value={partnerPublicKeyPem}
                onChange={(e) => setPartnerPublicKeyPem(e.target.value)}
                className="ledger-input font-mono-tabular text-[11px]"
              />
            </div>
          ) : (
            <div>
              <label htmlFor="partner-secret-env-var" className="ledger-label">
                HMAC Secret Reference Key
              </label>
              <input
                id="partner-secret-env-var"
                data-testid="partner-secret-env-var"
                type="text"
                required
                placeholder="THAID_PORTAL_HMAC_SECRET"
                value={partnerSecretEnvVar}
                onChange={(e) => setPartnerSecretEnvVar(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Key inside <code className="font-mono-tabular">PARTNER_HMAC_SECRETS_JSON</code> or
                Control Plane environment variable. Raw secrets are never stored in the database.
              </p>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-citizen-claim" className="ledger-label">
                Citizen ID Claim
              </label>
              <input
                id="partner-citizen-claim"
                data-testid="partner-citizen-claim"
                type="text"
                required
                placeholder="pid"
                value={partnerCitizenIdClaim}
                onChange={(e) => setPartnerCitizenIdClaim(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-email-domain" className="ledger-label">
                Fallback Email Domain
              </label>
              <input
                id="partner-email-domain"
                type="text"
                required
                placeholder="citizen.gov.local"
                value={partnerEmailDomainFallback}
                onChange={(e) => setPartnerEmailDomainFallback(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label htmlFor="partner-default-team" className="ledger-label">
              Default Program Cohort Team
            </label>
            <select
              id="partner-default-team"
              data-testid="partner-default-team"
              value={partnerDefaultTeamId}
              onChange={(e) => setPartnerDefaultTeamId(e.target.value)}
              className="ledger-input"
            >
              <option value="">— Auto-select default active team —</option>
              {allTeamsFlat.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name} ({t.buName})
                </option>
              ))}
            </select>
          </div>

          {/* SEC-01: Optional Allowed Cohort Teams Multi-Select */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink-secondary">
                Allowed Cohort Teams (Optional)
              </span>
              {partnerAllowedTeamIds.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setPartnerAllowedTeamIds([])}
                  className="text-[11px] font-medium text-plot hover:underline"
                >
                  Clear ({partnerAllowedTeamIds.length})
                </button>
              ) : null}
            </div>
            <div
              data-testid="partner-allowed-teams-list"
              className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-paper p-2.5"
            >
              {allTeamsFlat.length === 0 ? (
                <p className="text-[11px] text-ink-muted">No active teams available.</p>
              ) : (
                allTeamsFlat.map((t) => {
                  const checked = partnerAllowedTeamIds.includes(t.teamId);
                  return (
                    <label
                      key={t.teamId}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-surface-hover"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          data-testid={`partner-allowed-team-${t.teamId}`}
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setPartnerAllowedTeamIds((prev) =>
                                prev.includes(t.teamId) ? prev : [...prev, t.teamId],
                              );
                            } else {
                              setPartnerAllowedTeamIds((prev) =>
                                prev.filter((id) => id !== t.teamId),
                              );
                            }
                          }}
                          className="h-3.5 w-3.5 accent-plot"
                        />
                        <span className="font-medium text-ink">{t.name}</span>
                      </span>
                      <span className="font-mono-tabular text-[10.5px] text-muted">
                        {t.buName}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
            <p className="ledger-hint">
              Restricts which teams a partner assertion&apos;s{' '}
              <code className="font-mono-tabular">team_id</code> claim may target. Leave unchecked
              to lock auto-provisioning strictly to the Default Program Cohort Team above.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="partner-monthly-usd" className="ledger-label">
                Monthly Cap (USD)
              </label>
              <input
                id="partner-monthly-usd"
                data-testid="partner-monthly-usd"
                type="number"
                min="0"
                step="0.5"
                value={partnerMonthlyUsd}
                onChange={(e) => setPartnerMonthlyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-daily-usd" className="ledger-label">
                Daily Cap (USD)
              </label>
              <input
                id="partner-daily-usd"
                data-testid="partner-daily-usd"
                type="number"
                min="0"
                step="0.25"
                value={partnerDailyUsd}
                onChange={(e) => setPartnerDailyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-max-parallel" className="ledger-label">
                Max Parallel Reqs
              </label>
              <input
                id="partner-max-parallel"
                data-testid="partner-max-parallel"
                type="number"
                min="1"
                max="1000"
                value={partnerMaxParallel}
                onChange={(e) => setPartnerMaxParallel(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-1">
            <label className="flex items-center gap-2 text-xs font-medium text-ink">
              <input
                id="partner-enabled-checkbox"
                type="checkbox"
                checked={partnerEnabled}
                onChange={(e) => setPartnerEnabled(e.target.checked)}
                className="h-4 w-4 accent-plot"
              />
              Portal Enabled
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-ink">
              <input
                id="partner-autoprovision-checkbox"
                type="checkbox"
                checked={partnerAllowAutoProvision}
                onChange={(e) => setPartnerAllowAutoProvision(e.target.checked)}
                className="h-4 w-4 accent-plot"
              />
              Auto-provision new citizens (1 Citizen = 1 Grant)
            </label>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Add / Edit Mapping Drawer (ACC-04) */}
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
            ? 'Update the target Business Unit, Team, RBAC role, or evaluation priority.'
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

          <div>
            <label
              htmlFor="map-provider"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              Identity Provider {editingMapping ? '(Read-Only)' : ''}
            </label>
            <select
              id="map-provider"
              disabled={Boolean(editingMapping)}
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
            <label
              htmlFor="map-group-name"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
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
            <label
              htmlFor="map-bu"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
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
            <label
              htmlFor="map-team"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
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

      {/* ACC-05: Dry-Run Directory Sync Per-User Diff Drawer */}
      <SlideOverDrawer
        open={dryRunDrawerOpen && Boolean(lastSyncResult?.dryRun)}
        onClose={() => setDryRunDrawerOpen(false)}
        title="Dry-Run Sync Preview (Planned User Diff)"
        subtitle={
          lastSyncResult
            ? `${formatIdpProviderLabel(lastSyncResult.provider)} · ${formatSyncModeLabel(lastSyncResult.syncMode)} · No database or gateway writes performed`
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
                disabled={syncing}
                onClick={() => {
                  setDryRunDrawerOpen(false);
                  void handleRunSync(false);
                }}
                className="ledger-btn-primary"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                {syncing ? 'Syncing…' : 'Apply Live Directory Sync'}
              </button>
            ) : null}
          </>
        }
      >
        {lastSyncResult ? (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10.5px] font-semibold text-muted uppercase">
                  Planned Creates
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-healthy">
                  {lastSyncResult.plannedCreates ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10.5px] font-semibold text-muted uppercase">
                  Planned Updates
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-plot">
                  {lastSyncResult.plannedUpdates ?? 0}
                </p>
              </div>
              <div className="rounded-lg border border-line bg-paper p-3">
                <span className="block text-[10.5px] font-semibold text-muted uppercase">
                  Planned Offboards
                </span>
                <p className="mt-1 font-mono-tabular text-lg font-semibold text-status-blocked">
                  {lastSyncResult.plannedOffboards ?? 0}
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
                    className="w-full min-w-[560px] border-collapse text-left text-xs"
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
                            <td className="px-3 py-2.5 font-mono-tabular text-[11.5px] font-medium text-ink">
                              {act.email}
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
    </div>
  );
}
