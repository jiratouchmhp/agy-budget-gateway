import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  HierarchyTreeResponse,
  IdpConfig,
  IdpGroupMapping,
  IdpProvider,
  IdpSyncResult,
  UserNode,
  UserRole,
} from '@agy/shared';
import {
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  ShieldOff,
  Trash2,
} from 'lucide-react';
import {
  createIdpMapping,
  deleteIdpMapping,
  getHierarchy,
  getIdpConfig,
  getIdpMappings,
  revokeUser,
  runIdpSync,
  updateIdpConfig,
} from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag, UserStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { formatDateTime, formatRelativeTime, formatRoleLabel } from '../utils/format';

export function IdentityPage() {
  const { pushToast } = useToast();
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
  const [hierarchy, setHierarchy] = useState<HierarchyTreeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Editable IdP Config form state
  const [activeProvider, setActiveProvider] = useState<IdpProvider>('entra_id');
  const [entraTenantId, setEntraTenantId] = useState('');
  const [entraClientId, setEntraClientId] = useState('');
  const [entraIssuerUrl, setEntraIssuerUrl] = useState('');
  const [gcpClientId, setGcpClientId] = useState('');
  const [gcpDomain, setGcpDomain] = useState('');
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState('15');
  const [autoOffboardEnabled, setAutoOffboardEnabled] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<IdpSyncResult | null>(null);

  // Add Mapping Drawer
  const [mappingDrawerOpen, setMappingDrawerOpen] = useState(false);
  const [mapProvider, setMapProvider] = useState<IdpProvider>('entra_id');
  const [mapGroupId, setMapGroupId] = useState('');
  const [mapGroupName, setMapGroupName] = useState('');
  const [mapBuId, setMapBuId] = useState('');
  const [mapTeamId, setMapTeamId] = useState('');
  const [mapRole, setMapRole] = useState<UserRole>('developer');
  const [mapPriority, setMapPriority] = useState('100');
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [cfg, maps, h] = await Promise.all([
        getIdpConfig(),
        getIdpMappings(),
        getHierarchy(),
      ]);
      setConfig(cfg);
      setActiveProvider(cfg.activeProvider);
      setEntraTenantId(cfg.entraTenantId);
      setEntraClientId(cfg.entraClientId);
      setEntraIssuerUrl(cfg.entraIssuerUrl);
      setGcpClientId(cfg.gcpClientId);
      setGcpDomain(cfg.gcpDomain);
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

  const primaryOrg = hierarchy?.organizations[0];
  const businessUnits = useMemo(() => primaryOrg?.businessUnits ?? [], [primaryOrg]);
  const selectedBU = useMemo(
    () => businessUnits.find((b) => b.buId === mapBuId) ?? businessUnits[0],
    [businessUnits, mapBuId],
  );
  const availableTeams = useMemo(() => selectedBU?.teams ?? [], [selectedBU]);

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

  const allUsers = useMemo(() => {
    const out: Array<{ user: UserNode; buName: string; teamName: string }> = [];
    if (!hierarchy) return out;
    for (const org of hierarchy.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          for (const user of team.users) {
            out.push({ user, buName: bu.name, teamName: team.name });
          }
        }
      }
    }
    return out;
  }, [hierarchy]);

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
        syncIntervalMinutes: Math.max(5, Math.round(Number(syncIntervalMinutes) || 15)),
        autoOffboardEnabled,
      });
      setConfig(updated);
      pushToast({
        variant: 'success',
        title: 'IdP configuration updated',
        description: `Active identity provider set to ${
          activeProvider === 'entra_id' ? 'Microsoft Entra ID' : 'Google Cloud Identity'
        }.`,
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

  async function handleRunSync() {
    setSyncing(true);
    try {
      const res = await runIdpSync();
      setLastSyncResult(res);
      pushToast({
        variant: 'success',
        title: 'Directory sync completed',
        description: `Checked ${res.usersChecked} users · ${res.usersUpdated} updated · ${res.usersOffboarded} offboarded · ${res.keysRevoked} key(s) revoked.`,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Directory sync failed',
        description: err instanceof Error ? err.message : 'Unable to execute IdP directory sync',
      });
    } finally {
      setSyncing(false);
    }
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
        description: 'New SSO logins matching this IdP group will inherit the target Team budget.',
      });
      setMappingDrawerOpen(false);
      setMapGroupId('');
      setMapGroupName('');
      await loadData(true);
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
      await loadData(true);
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
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke user keys',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  if (loading && !config) return <LoadingLedger rows={6} />;
  if (error && !config) return <ErrorBanner message={error} onRetry={() => void loadData(false)} />;
  if (!config) return null;

  return (
    <div className="space-y-6" data-testid="identity-page">
      {/* SECTION 1: Pluggable IdP Configuration */}
      <section className="ledger-surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
          <div>
            <h2 className="text-[15px] font-semibold text-ink-primary">
              Pluggable Enterprise Identity Provider (OIDC &amp; Group Sync)
            </h2>
            <p className="mt-0.5 text-xs text-ink-secondary">
              Configure Microsoft Entra ID or Google Cloud Identity for SSO claims resolution and
              automated offboarding revocation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono-tabular text-[11px] text-ink-muted">
              Last sync: {formatRelativeTime(config.lastSyncAt)}
            </span>
            <button
              type="button"
              id="btn-run-idp-sync"
              data-testid="btn-run-idp-sync"
              disabled={syncing}
              onClick={() => void handleRunSync()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Syncing Directory…' : 'Run Directory Sync Now'}
            </button>
          </div>
        </div>

        {lastSyncResult ? (
          <div
            data-testid="idp-sync-banner"
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-healthy-border bg-status-healthy-bg/70 px-4 py-2.5 text-xs"
          >
            <span className="font-medium text-status-healthy">
              Directory sync completed ({lastSyncResult.provider}) at{' '}
              {formatDateTime(lastSyncResult.syncedAt)}
            </span>
            <span className="font-mono-tabular text-ink-primary">
              {lastSyncResult.usersChecked} checked · {lastSyncResult.usersUpdated} updated ·{' '}
              {lastSyncResult.usersOffboarded} offboarded · {lastSyncResult.keysRevoked} keys
              revoked
            </span>
          </div>
        ) : null}

        <form onSubmit={handleSaveIdpConfig} className="mt-5 space-y-5">
          {/* Provider Switch */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <span className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Active Primary Provider
              </span>
              <div
                role="radiogroup"
                aria-label="Primary identity provider"
                className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
              >
                <button
                  type="button"
                  id="idp-select-entra"
                  data-testid="idp-select-entra"
                  onClick={() => setActiveProvider('entra_id')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    activeProvider === 'entra_id'
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  Microsoft Entra ID (Azure AD)
                </button>
                <button
                  type="button"
                  id="idp-select-gcp"
                  data-testid="idp-select-gcp"
                  onClick={() => setActiveProvider('gcp_cloud_identity')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    activeProvider === 'gcp_cloud_identity'
                      ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                      : 'text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  Google Cloud Identity
                </button>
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

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Entra ID Fields */}
            <div className="space-y-3 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">Microsoft Entra ID</h3>
                {activeProvider === 'entra_id' ? (
                  <StatusTag label="PRIMARY" tone="healthy" mono />
                ) : (
                  <StatusTag label="STANDBY" tone="neutral" mono />
                )}
              </div>
              <div>
                <label htmlFor="entra-tenant" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Tenant ID
                </label>
                <input
                  id="entra-tenant"
                  type="text"
                  value={entraTenantId}
                  onChange={(e) => setEntraTenantId(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
              <div>
                <label htmlFor="entra-client" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  App Registration Client ID
                </label>
                <input
                  id="entra-client"
                  type="text"
                  value={entraClientId}
                  onChange={(e) => setEntraClientId(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
              <div>
                <label htmlFor="entra-issuer" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  OIDC Issuer URL
                </label>
                <input
                  id="entra-issuer"
                  type="url"
                  value={entraIssuerUrl}
                  onChange={(e) => setEntraIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
            </div>

            {/* GCP Cloud Identity Fields */}
            <div className="space-y-3 rounded-lg border border-border bg-surface-subtle/35 p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink-primary">Google Cloud Identity</h3>
                {activeProvider === 'gcp_cloud_identity' ? (
                  <StatusTag label="PRIMARY" tone="healthy" mono />
                ) : (
                  <StatusTag label="STANDBY" tone="neutral" mono />
                )}
              </div>
              <div>
                <label htmlFor="gcp-domain" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Workspace / Cloud Identity Domain
                </label>
                <input
                  id="gcp-domain"
                  type="text"
                  value={gcpDomain}
                  onChange={(e) => setGcpDomain(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
              <div>
                <label htmlFor="gcp-client" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  OAuth 2.0 Client ID
                </label>
                <input
                  id="gcp-client"
                  type="text"
                  value={gcpClientId}
                  onChange={(e) => setGcpClientId(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
              </div>
              <div>
                <label htmlFor="idp-sync-interval" className="mb-1 block text-[11px] font-medium text-ink-secondary">
                  Cloud Scheduler Reconciliation Interval (Minutes)
                </label>
                <input
                  id="idp-sync-interval"
                  type="number"
                  min="5"
                  max="1440"
                  value={syncIntervalMinutes}
                  onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                  className="ledger-input font-mono-tabular text-xs"
                />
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
              Deterministic priority ordering resolves OIDC group claims to exact budget hierarchy
              scopes.
            </p>
          </div>
          <button
            type="button"
            id="btn-add-mapping"
            data-testid="btn-add-mapping"
            onClick={() => {
              setMapProvider(activeProvider);
              setMappingError(null);
              setMappingDrawerOpen(true);
            }}
            className="ledger-btn-primary"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Mapping
          </button>
        </div>

        {mappings.length === 0 ? (
          <EmptyState
            title="No IdP group mappings configured"
            description="Create a rule binding an Entra ID security group or Google Group to a BU and Team."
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
                        label={m.idpProvider === 'entra_id' ? 'Entra ID' : 'GCP Identity'}
                        tone={m.idpProvider === 'entra_id' ? 'cobalt' : 'healthy'}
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

      {/* SECTION 3: Active User Virtual Keys & Instant Offboarding */}
      <section className="ledger-surface overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink-primary">
              Active User Keys &amp; Instant Offboarding
            </h2>
            <p className="text-xs text-ink-muted">
              Revoking a user deletes all LiteLLM virtual keys and blocks gateway access within 1
              second.
            </p>
          </div>
          <span className="font-mono-tabular text-xs text-ink-muted">
            {allUsers.reduce((sum, item) => sum + item.user.activeKeyCount, 0)} active keys across{' '}
            {allUsers.length} users
          </span>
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
              {allUsers.map(({ user, buName, teamName }) => (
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
                    <p className="text-ink-primary">{buName}</p>
                    <p className="text-[11px] text-ink-muted">{teamName}</p>
                  </td>
                  <td className="px-3.5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag
                        label={user.idpProvider === 'entra_id' ? 'Entra ID' : 'GCP Identity'}
                        tone={user.idpProvider === 'entra_id' ? 'cobalt' : 'healthy'}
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
                      onClick={() => void handleInstantOffboard(user)}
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
      </section>

      {/* Add Mapping Drawer */}
      <SlideOverDrawer
        open={mappingDrawerOpen}
        onClose={() => setMappingDrawerOpen(false)}
        title="Add IdP Group Mapping Rule"
        subtitle="Maps an OIDC security group claim to a Business Unit, Team, and default RBAC role."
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

          <div>
            <label htmlFor="map-provider" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              Identity Provider
            </label>
            <select
              id="map-provider"
              value={mapProvider}
              onChange={(e) => setMapProvider(e.target.value as IdpProvider)}
              className="ledger-input"
            >
              <option value="entra_id">Microsoft Entra ID</option>
              <option value="gcp_cloud_identity">Google Cloud Identity</option>
            </select>
          </div>

          <div>
            <label htmlFor="map-group-name" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              IdP Group Name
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
            <label htmlFor="map-group-id" className="mb-1.5 block text-xs font-medium text-ink-secondary">
              IdP Group Object ID / Email
            </label>
            <input
              id="map-group-id"
              data-testid="map-group-id"
              type="text"
              required
              placeholder="e.g. grp-entra-sre-009 or ai-sre@acme.internal"
              value={mapGroupId}
              onChange={(e) => setMapGroupId(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>

          <div>
            <label htmlFor="map-bu" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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
            <label htmlFor="map-team" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="map-role" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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
              <label htmlFor="map-priority" className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Match Priority (Lower First)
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
            </div>
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}
