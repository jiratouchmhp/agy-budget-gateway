import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DiscoveredIdpGroup,
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpProvider,
  IdpSyncResult,
  PaginatedUsersResponse,
  UnmappedUserPolicy,
  UserNode,
  UserRole,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import {
  createIdpMapping,
  deleteIdpMapping,
  discoverIdentityGroups,
  getHierarchy,
  getIdpConfig,
  getIdpMappings,
  getPaginatedUsers,
  revokeUser,
  runIdpSync,
  updateIdpConfig,
  type DiscoverIdentityGroupsResponse,
} from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { PaginationBar } from '../components/PaginationBar';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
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

export function IdentityPage({ onOpenPeople }: { onOpenPeople?: () => void }) {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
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
  const [lastSyncResult, setLastSyncResult] = useState<IdpSyncResult | null>(null);

  // Add Mapping Drawer
  const [mappingDrawerOpen, setMappingDrawerOpen] = useState(false);
  const [mapProvider, setMapProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [mapGroupId, setMapGroupId] = useState('');
  const [mapGroupName, setMapGroupName] = useState('');
  const [mapBuId, setMapBuId] = useState('');
  const [mapTeamId, setMapTeamId] = useState('');
  const [mapRole, setMapRole] = useState<UserRole>('developer');
  const [mapPriority, setMapPriority] = useState('100');
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<UserNode | null>(null);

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
      const [cfg, maps, h] = await Promise.all([
        getIdpConfig(),
        getIdpMappings(),
        getHierarchy({ includeUsers: false }),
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
      setUnmappedUserPolicy(cfg.unmappedUserPolicy ?? 'deny');
      setDefaultTeamId(cfg.defaultTeamId ?? '');
      setAllowLocalSelfRegistration(Boolean(cfg.allowLocalSelfRegistration));
      setBootstrapAdminRetired(Boolean(cfg.bootstrapAdminRetired));
      setSyncIntervalMinutes(String(cfg.syncIntervalMinutes));
      setAutoOffboardEnabled(cfg.autoOffboardEnabled);
      setMappings(maps);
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
    const out: Array<{ teamId: string; name: string; buId: string; buName: string }> = [];
    for (const bu of businessUnits) {
      for (const team of bu.teams) {
        if (team.active) {
          out.push({ teamId: team.teamId, name: team.name, buId: bu.buId, buName: bu.name });
        }
      }
    }
    return out;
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
    setSyncing(true);
    try {
      const res = await runIdpSync({ dryRun });
      setLastSyncResult(res);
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
    setMapProvider(group?.provider ?? activeProvider);
    setMapGroupId(group?.groupId ?? '');
    setMapGroupName(group?.displayName ?? '');
    setMappingError(null);
    setMappingDrawerOpen(true);
  }

  async function handleCreateMapping(e: React.FormEvent) {
    e.preventDefault();
    if (!primaryOrg) return;
    setMappingError(null);
    setSavingMapping(true);
    try {
      await createIdpMapping({
        idpProvider: mapProvider,
        idpGroupId: mapGroupId.trim(),
        idpGroupName: mapGroupName.trim(),
        orgId: primaryOrg.orgId,
        buId: mapBuId,
        teamId: mapTeamId,
        assignedRole: mapRole,
        priority: Math.max(1, Math.round(Number(mapPriority) || 100)),
      });
      pushToast({
        variant: 'success',
        title: `Mapping rule "${mapGroupName.trim()}" added`,
        description: 'New SSO logins and directory syncs matching this group inherit the target Team budget.',
      });
      setMappingDrawerOpen(false);
      setMapGroupId('');
      setMapGroupName('');
      await Promise.all([loadData(true), loadUsersPage()]);
    } catch (err) {
      setMappingError(err instanceof Error ? err.message : 'Failed to create group mapping');
    } finally {
      setSavingMapping(false);
    }
  }

  async function handleDeleteMapping(mapping: IdpGroupMapping) {
    try {
      await deleteIdpMapping(mapping.mappingId);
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
          </div>
        </div>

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
              <span className="font-mono-tabular text-ink-primary">
                {lastSyncResult.dryRun
                  ? `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.plannedCreates ?? 0} to create · ${lastSyncResult.plannedUpdates ?? 0} to update · ${lastSyncResult.plannedOffboards ?? 0} to offboard`
                  : `${lastSyncResult.groupsDiscovered} groups · ${lastSyncResult.usersChecked} checked · ${lastSyncResult.usersCreated} created · ${lastSyncResult.usersUpdated} updated · ${lastSyncResult.usersOffboarded} offboarded · ${lastSyncResult.keysRevoked} keys revoked`}
              </span>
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
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">
                  Generic OIDC (Okta / Ping / Keycloak / Auth0)
                </h3>
                {activeProvider === 'generic_oidc' ? (
                  <StatusTag label="PRIMARY" tone="healthy" mono />
                ) : (
                  <StatusTag label="STANDBY" tone="neutral" mono />
                )}
              </div>
              <div>
                <label htmlFor="generic-oidc-issuer" className="ledger-label">
                  OIDC Issuer URL
                </label>
                <input
                  id="generic-oidc-issuer"
                  data-testid="identity-oidc-issuer"
                  type="url"
                  placeholder="https://idp.company.example.com/oauth2/default"
                  value={oidcIssuerUrl}
                  onChange={(e) => setOidcIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">HTTPS issuer URL serving OIDC discovery metadata.</p>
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
        </form>
      </section>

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
                {mappings.map((m) => (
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
                      <span className="font-medium text-ink-primary">{m.buName ?? m.buId}</span>
                      <span className="mx-1.5 text-ink-muted">/</span>
                      <span className="text-ink-secondary">{m.teamName ?? m.teamId}</span>
                    </td>
                    <td className="px-3.5 py-3 text-ink-secondary">
                      {formatRoleLabel(m.assignedRole)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary">
                      {m.priority}
                    </td>
                    <td className="px-3.5 py-3 text-right">
                      <button
                        type="button"
                        id={`delete-mapping-${m.mappingId}`}
                        data-testid={`delete-mapping-${m.mappingId}`}
                        onClick={() => void handleDeleteMapping(m)}
                        aria-label={`Delete mapping ${m.idpGroupName}`}
                        className="rounded-md border border-border bg-surface p-1.5 text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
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

      {/* Add Mapping Drawer */}
      <SlideOverDrawer
        open={mappingDrawerOpen}
        onClose={() => setMappingDrawerOpen(false)}
        title="Add IdP Group Mapping Rule"
        subtitle="Maps an IdP security group claim to a Business Unit, Team, and default RBAC role."
        testId="add-mapping-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setMappingDrawerOpen(false)}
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
              {savingMapping ? 'Creating…' : 'Save Mapping Rule'}
            </button>
          </>
        }
      >
        <form id="add-mapping-form" onSubmit={handleCreateMapping} className="space-y-4">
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
              Identity Provider
            </label>
            <select
              id="map-provider"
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
              IdP Group Object ID / Email
            </label>
            <input
              id="map-group-id"
              data-testid="map-group-id"
              type="text"
              list="identity-discovered-groups-list"
              required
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
    </div>
  );
}
