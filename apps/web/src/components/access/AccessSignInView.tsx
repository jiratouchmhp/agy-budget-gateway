import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  IdpConfig,
  IdpGroupMapping,
  IdpLiveTestResponse,
  IdpProvider,
  IdpSourceConfig,
  IdpSourceStatusItem,
  IdpStatusSummary,
  PartnerFederationConfig,
} from '@agy/shared';
import { Check, Copy, RefreshCw, X } from 'lucide-react';
import {
  deleteIdpSource,
  getIdpConfig,
  getIdpMappings,
  getIdpSources,
  getIdpStatus,
  getPartnerConfigs,
  rotateIdpSourceScimToken,
  runIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpSource,
} from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import {
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatSyncModeLabel,
  pluralize,
} from '../../utils/format';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { IdpLiveTestChecklist } from '../identity/IdpLiveTestChecklist';
import { IdpSetupWizard } from '../identity/IdpSetupWizard';
import { Dialog } from '../ui/Dialog';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { EmptyNote, LoadError, Section, Skeleton, linkClass } from '../ui/Page';
import {
  AccessSignInDisclosures,
  type BusinessUnitOption,
  type DetailedIdpSyncResult,
  type TeamFlatOption,
} from './AccessSignInDisclosures';
import { AccessSourceDrawer, SCIM_UNREACHABLE_TEXT } from './AccessSourceDrawer';

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatSourceProviderLabel(provider: IdpProvider): string {
  if (provider === 'saml_sso') return 'SAML 2.0 sign-in';
  return formatIdpProviderLabel(provider);
}

function deriveEndpoint(
  source: IdpSourceConfig,
  item: IdpSourceStatusItem | undefined,
): string {
  if (item?.tenantOrDomain) return item.tenantOrDomain;
  switch (source.provider) {
    case 'gcp_cloud_identity':
      return source.gcpDomain.trim() || source.gcpCustomerId.trim() || 'Google Workspace';
    case 'entra_id':
      return source.entraTenantId.trim() || source.entraIssuerUrl.trim() || 'Not configured yet';
    case 'generic_oidc':
      return source.oidcIssuerUrl.trim() || 'Not configured yet';
    case 'saml_sso':
      return source.samlEntityId?.trim() || source.samlSsoUrl?.trim() || 'Not configured yet';
    case 'standalone_local':
    case 'self_serve':
      return 'Managed in this console';
  }
}

function formatPostureSentence(status: IdpStatusSummary, primary: IdpSourceConfig | null): string {
  const providerName = primary
    ? formatSourceProviderLabel(primary.provider)
    : formatSourceProviderLabel(status.activeProvider);
  const peopleCount = pluralize(
    status.directorySync.activeUsersCount,
    'person with access',
    'people with access',
  );
  if (status.overallStatus === 'local_mode' || isStandaloneProvider(status.activeProvider)) {
    return `Signed in with local accounts · ${peopleCount}.`;
  }
  const syncPart = status.directorySync.lastSyncAt
    ? `last synced ${formatRelativeTime(status.directorySync.lastSyncAt)}`
    : 'not synced yet';
  return `Signed in through ${providerName} · ${syncPart} · ${peopleCount}.`;
}

export interface AccessSignInViewProps {
  connectWizardRequestNonce: number;
}

export function AccessSignInView({ connectWizardRequestNonce }: AccessSignInViewProps) {
  const { can, capabilities, tree } = useSession();
  const { pushToast } = useToast();

  const canManageIdentity = can.canManageIdentityAndSync;
  const scimBaseUrl = capabilities.scimBaseUrl ?? null;
  const canAddSaml = capabilities.iapProtected !== true;

  const [status, setStatus] = useState<IdpStatusSummary | null>(null);
  const [sources, setSources] = useState<IdpSourceConfig[]>([]);
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
  const [partners, setPartners] = useState<PartnerFederationConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Actions state
  const [testingSourceId, setTestingSourceId] = useState<string | null>(null);
  const [syncingSourceId, setSyncingSourceId] = useState<string | null>(null);
  const [scimBusySourceId, setScimBusySourceId] = useState<string | null>(null);
  const [revealedScimTokens, setRevealedScimTokens] = useState<Record<string, string>>({});
  const [inlineTestResult, setInlineTestResult] = useState<{
    sourceId: string;
    result: IdpLiveTestResponse;
  } | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<DetailedIdpSyncResult | null>(null);
  const [dryRunDrawerOpen, setDryRunDrawerOpen] = useState(false);

  // Wizard / Edit drawer / Remove confirm dialog
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardMode, setWizardMode] = useState<'add' | 'edit'>('add');
  const [wizardSource, setWizardSource] = useState<IdpSourceConfig | null>(null);
  const [wizardInitialStep, setWizardInitialStep] = useState<1 | 2 | 3 | 4 | undefined>(undefined);
  const lastWizardNonceRef = useRef(0);

  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<IdpSourceConfig | null>(null);
  const [sourceToRemove, setSourceToRemove] = useState<IdpSourceConfig | null>(null);
  const [removingSource, setRemovingSource] = useState(false);

  // Copy feedback
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  function copyValue(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
  }

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [statusRes, sourcesRes, cfg, maps, partnerList] = await Promise.all([
        getIdpStatus(),
        getIdpSources(),
        getIdpConfig(),
        getIdpMappings(),
        getPartnerConfigs().catch(() => []),
      ]);
      setStatus(statusRes);
      setSources(sourcesRes);
      setConfig(cfg);
      setMappings(maps);
      setPartners(partnerList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sign-in settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  // Open wizard when header primary button is clicked
  useEffect(() => {
    if (
      connectWizardRequestNonce > 0 &&
      connectWizardRequestNonce !== lastWizardNonceRef.current &&
      canManageIdentity
    ) {
      lastWizardNonceRef.current = connectWizardRequestNonce;
      const primary = sources.find((s) => s.isPrimary) ?? sources[0] ?? null;
      if (status?.overallStatus === 'not_configured' && primary) {
        setWizardMode('edit');
        setWizardSource(primary);
        setWizardInitialStep(1);
      } else {
        setWizardMode('add');
        setWizardSource(null);
        setWizardInitialStep(1);
      }
      setWizardOpen(true);
    }
  }, [connectWizardRequestNonce, canManageIdentity, sources, status?.overallStatus]);

  const primaryOrg = tree?.organizations?.[0] ?? null;
  const businessUnits: BusinessUnitOption[] = useMemo(
    () =>
      (primaryOrg?.businessUnits ?? []).map((b) => ({
        buId: b.buId,
        orgId: primaryOrg?.orgId ?? b.orgId,
        name: b.name,
        teams: b.teams,
      })),
    [primaryOrg],
  );

  const allTeamsFlat: TeamFlatOption[] = useMemo(() => {
    const out: TeamFlatOption[] = [];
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

  const sortedSources = useMemo(
    () =>
      [...sources].sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.name.localeCompare(b.name);
      }),
    [sources],
  );

  const statusBySourceId = useMemo(
    () => new Map((status?.sources ?? []).map((item) => [item.sourceId, item])),
    [status?.sources],
  );

  const primarySource = useMemo(
    () => sortedSources.find((s) => s.isPrimary) ?? sortedSources[0] ?? null,
    [sortedSources],
  );

  const hasExternalEnabledSource = useMemo(
    () => sources.some((s) => s.enabled && !isStandaloneProvider(s.provider)),
    [sources],
  );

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
        title: `Live test for "${source.name}": ${res.overallStatus}`,
        description: res.message,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Live test failed for "${source.name}"`,
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setTestingSourceId(null);
    }
  }

  async function handleRunSync(dryRun = false, targetSourceId?: string) {
    if (!canManageIdentity) return;
    setSyncingSourceId(targetSourceId ?? 'all');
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
          ? 'Sync preview ready'
          : `Directory sync finished (${formatSyncModeLabel(res.syncMode)})`,
        description: dryRun
          ? `${res.plannedCreates ?? 0} to add · ${res.plannedUpdates ?? 0} to update · ${res.plannedOffboards ?? 0} to offboard.`
          : `${res.usersCreated} added · ${res.usersUpdated} updated · ${res.usersOffboarded} offboarded.`,
      });
      if (!dryRun) await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: dryRun ? 'Sync preview failed' : 'Directory sync failed',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSyncingSourceId(null);
    }
  }

  async function handleSetPrimary(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    try {
      await updateIdpSource(source.sourceId, { isPrimary: true });
      pushToast({ variant: 'success', title: `Set "${source.name}" as primary sign-in source` });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not set primary source',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    }
  }

  async function handleConfirmRemoveSource() {
    if (!sourceToRemove || !canManageIdentity) return;
    const src = sourceToRemove;
    setRemovingSource(true);
    try {
      await deleteIdpSource(src.sourceId);
      setSourceToRemove(null);
      if (inlineTestResult?.sourceId === src.sourceId) setInlineTestResult(null);
      pushToast({ variant: 'info', title: `Removed "${src.name}"` });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not remove sign-in source',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRemovingSource(false);
    }
  }

  async function handleToggleScim(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    const nextEnabled = !source.scimEnabled;
    setScimBusySourceId(source.sourceId);
    try {
      await updateIdpSource(source.sourceId, { scimEnabled: nextEnabled });
      pushToast({
        variant: 'success',
        title: `SCIM ${nextEnabled ? 'turned on' : 'turned off'} for ${source.name}`,
        description: !nextEnabled
          ? 'Incoming SCIM requests for this source will be rejected.'
          : scimBaseUrl
            ? 'Generate a SCIM token next, then paste it in your identity provider.'
            : SCIM_UNREACHABLE_TEXT,
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update SCIM setting',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  async function handleRotateScimToken(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setScimBusySourceId(source.sourceId);
    try {
      const res = await rotateIdpSourceScimToken(source.sourceId);
      setRevealedScimTokens((prev) => ({ ...prev, [source.sourceId]: res.token }));
      pushToast({
        variant: 'success',
        title: `New SCIM token generated for ${source.name}`,
        description: 'Copy this token now — it will not be shown again.',
      });
      await loadData(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not generate SCIM token',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  function handleFixInWizard() {
    const failing = status?.sources.find(
      (i) => i.overallStatus === 'not_configured' || i.overallStatus === 'action_required',
    );
    const target = (failing ? sources.find((s) => s.sourceId === failing.sourceId) : null) ?? primarySource;
    if (!target) {
      setWizardMode('add');
      setWizardSource(null);
      setWizardInitialStep(1);
    } else {
      const st = statusBySourceId.get(target.sourceId);
      setWizardMode('edit');
      setWizardSource(target);
      setWizardInitialStep(st?.overallStatus === 'not_configured' ? 2 : 3);
    }
    setWizardOpen(true);
  }

  if (loading && !status) {
    return (
      <div className="space-y-6" aria-busy="true">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-44 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (error && !status) {
    return (
      <LoadError
        what="Sign-in settings"
        detail={error}
        onRetry={() => void loadData(false)}
      />
    );
  }

  if (!status) return null;

  const needsAttention =
    status.overallStatus === 'action_required' || status.overallStatus === 'not_configured';
  const hasFailingSource = status.sources.some(
    (s) => s.overallStatus === 'action_required' || s.overallStatus === 'not_configured',
  );
  const conflictOnlyAttention =
    needsAttention && !hasFailingSource && status.directorySync.identityConflictCount > 0;
  const activeInlineSource =
    sources.find((s) => s.sourceId === (testingSourceId ?? inlineTestResult?.sourceId)) ?? null;
  const activeRoleMode =
    status.roleManagementMode ??
    config?.roleManagementMode ??
    primarySource?.roleManagementMode ??
    'platform_managed';

  return (
    <div className="space-y-8" data-testid="identity-page">
      {/* Calm top posture sentence */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <p className="max-w-[74ch] text-lead text-ink">
            {formatPostureSentence(status, primarySource)}
          </p>
          {status.directorySync.identityConflictCount > 0 ? (
            <Link
              to={{ page: 'people', params: { status: 'conflict' } }}
              className={`${linkClass} text-small`}
            >
              {pluralize(status.directorySync.identityConflictCount, 'sign-in conflict')} to review
            </Link>
          ) : null}
        </div>

        {needsAttention ? (
          <div
            data-testid="idp-hero-action-strip"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-4 py-3 text-body"
          >
            <p className="min-w-0 flex-1 text-ink">
              <strong className="font-semibold text-status-alert">Needs attention:</strong>{' '}
              {status.remediation || status.statusDetail}
            </p>
            {conflictOnlyAttention ? (
              <Link
                to={{ page: 'people', params: { status: 'conflict' } }}
                className="ledger-btn-secondary h-9 shrink-0"
              >
                Review conflicts
              </Link>
            ) : canManageIdentity ? (
              <button
                type="button"
                data-testid="btn-hero-fix-wizard"
                onClick={handleFixInWizard}
                className="ledger-btn-secondary h-9 shrink-0"
              >
                Fix in wizard
              </button>
            ) : null}
          </div>
        ) : null}

        {!canManageIdentity ? (
          <p
            data-testid="identity-bu-admin-readonly-note"
            className="text-small text-muted"
          >
            Sign-in providers and directory sync are managed by organization admins.
          </p>
        ) : null}
      </div>

      {/* Connected sign-in sources */}
      <Section
        title="Sign-in sources"
        hint="Identity providers connected to this console for sign-in, directory sync, and SCIM provisioning."
        action={
          canManageIdentity && hasExternalEnabledSource ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="btn-hero-preview-sync"
                disabled={Boolean(syncingSourceId)}
                onClick={() => void handleRunSync(true)}
                className="ledger-btn-secondary h-9"
              >
                Preview sync
              </button>
              <button
                type="button"
                data-testid="btn-hero-sync-all"
                disabled={Boolean(syncingSourceId)}
                onClick={() => void handleRunSync(false)}
                className="ledger-btn-secondary h-9"
              >
                <RefreshCw
                  className={`size-3.5 ${syncingSourceId === 'all' ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                {syncingSourceId === 'all'
                  ? 'Syncing…'
                  : sources.length > 1
                    ? 'Sync all'
                    : 'Sync now'}
              </button>
            </div>
          ) : undefined
        }
      >
        {sortedSources.length === 0 ? (
          <EmptyNote
            title="No sign-in sources connected yet"
            body="Connect Google Cloud Identity, Microsoft Entra ID, Okta, or another OIDC provider to manage access automatically."
          />
        ) : (
          <div
            data-testid="idp-sources-list"
            className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card"
          >
            {sortedSources.map((source) => {
              const item = statusBySourceId.get(source.sourceId);
              const endpoint = deriveEndpoint(source, item);
              const isExternal = !isStandaloneProvider(source.provider);
              const providerLabel = formatSourceProviderLabel(source.provider);
              const showSubtitle =
                source.name.trim().toLowerCase() !== providerLabel.trim().toLowerCase();
              const isTesting = testingSourceId === source.sourceId;
              const isSyncing = syncingSourceId === source.sourceId || syncingSourceId === 'all';
              const canRemove = canManageIdentity && !source.isPrimary && sortedSources.length > 1;
              const canSetPrimary = canManageIdentity && !source.isPrimary;

              const copyTarget: { key: string; label: string; value: string } | null =
                source.provider === 'gcp_cloud_identity' && status.controlPlaneServiceAccountEmail
                  ? {
                      key: `sa-${source.sourceId}`,
                      label: 'Service account',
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
                          key: `saml-${source.sourceId}`,
                          label: 'SP Metadata URL',
                          value: `${window.location.origin}/api/v1/auth/saml/metadata/${encodeURIComponent(source.sourceId)}`,
                        }
                      : null;

              const rowMenuItems: MenuItem[] = [];
              if (canManageIdentity) {
                if (isExternal && source.enabled) {
                  rowMenuItems.push({
                    id: 'sync',
                    label: isSyncing ? 'Syncing…' : 'Sync now',
                    disabled: Boolean(syncingSourceId),
                    onSelect: () => void handleRunSync(false, source.sourceId),
                  });
                  rowMenuItems.push({
                    id: 'preview',
                    label: 'Preview sync (dry run)',
                    disabled: Boolean(syncingSourceId),
                    onSelect: () => void handleRunSync(true, source.sourceId),
                  });
                }
                rowMenuItems.push({
                  id: 'edit',
                  label: 'Edit source settings',
                  onSelect: () => {
                    setEditingSource(source);
                    setSourceDrawerOpen(true);
                  },
                });
                rowMenuItems.push({
                  id: 'wizard',
                  label: 'Open setup wizard',
                  onSelect: () => {
                    setWizardMode('edit');
                    setWizardSource(source);
                    setWizardInitialStep(2);
                    setWizardOpen(true);
                  },
                });
                if (canSetPrimary) {
                  rowMenuItems.push({
                    id: 'primary',
                    label: 'Set as primary source',
                    onSelect: () => void handleSetPrimary(source),
                  });
                }
                if (canRemove) {
                  rowMenuItems.push({
                    id: 'remove',
                    label: 'Remove source',
                    danger: true,
                    onSelect: () => setSourceToRemove(source),
                  });
                }
              }

              const showAttentionTag =
                item?.overallStatus === 'action_required' ||
                item?.overallStatus === 'not_configured';

              return (
                <div
                  key={source.sourceId}
                  data-testid={`idp-source-row-${source.sourceId}`}
                  className="space-y-3 px-5 py-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-body font-semibold text-ink">{source.name}</span>
                        {showSubtitle ? (
                          <span className="text-small text-muted">{providerLabel}</span>
                        ) : null}
                        {source.isPrimary ? (
                          <StatusTag label="Primary" tone="cobalt" />
                        ) : (
                          <span className="font-mono-tabular text-caption text-muted">
                            Priority #{source.priority}
                          </span>
                        )}
                        {!source.enabled ? <StatusTag label="Disabled" tone="neutral" /> : null}
                        {showAttentionTag ? (
                          <StatusTag
                            label={
                              item?.overallStatus === 'not_configured'
                                ? 'Not configured'
                                : 'Needs attention'
                            }
                            tone="alert"
                          />
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-mid">
                        <span className="font-mono-tabular text-ink">{endpoint}</span>
                        {source.allowedDomains.length > 0 ? (
                          <span className="font-mono-tabular text-muted">
                            {source.allowedDomains.map((d) => `@${d}`).join(', ')}
                          </span>
                        ) : null}
                        {copyTarget ? (
                          <button
                            type="button"
                            data-testid={`copy-target-${source.sourceId}`}
                            onClick={() => copyValue(copyTarget.key, copyTarget.value)}
                            title={copyTarget.value}
                            className="inline-flex max-w-[280px] items-center gap-1 rounded-md border border-line bg-paper px-2 py-0.5 font-mono-tabular text-caption text-mid hover:border-plot hover:text-plot"
                          >
                            {copiedKey === copyTarget.key ? (
                              <Check className="size-3 shrink-0 text-positive" aria-hidden="true" />
                            ) : (
                              <Copy className="size-3 shrink-0 text-muted" aria-hidden="true" />
                            )}
                            <span className="truncate">
                              {copiedKey === copyTarget.key
                                ? `Copied ${copyTarget.label}`
                                : `${copyTarget.label}: ${copyTarget.value}`}
                            </span>
                          </button>
                        ) : null}
                      </div>

                      <p
                        className="font-mono-tabular text-caption text-muted"
                        title={
                          source.lastSyncAt ? `Last synced ${formatDateTime(source.lastSyncAt)}` : undefined
                        }
                      >
                        Last sync: {formatRelativeTime(source.lastSyncAt)}
                        {' · '}
                        Live test:{' '}
                        {source.lastLiveTestStatus === 'passed'
                          ? 'Passed'
                          : source.lastLiveTestStatus === 'warning'
                            ? 'Warnings'
                            : source.lastLiveTestStatus === 'failed'
                              ? 'Failed'
                              : 'Not tested'}
                        {source.lastLiveTestAt ? ` (${formatRelativeTime(source.lastLiveTestAt)})` : ''}
                        {item ? ` · ${pluralize(item.linkedUsersCount, 'linked account')}` : ''}
                      </p>
                    </div>

                    {canManageIdentity ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`btn-live-test-source-${source.sourceId}`}
                          disabled={Boolean(testingSourceId)}
                          onClick={() => void handleRunLiveTest(source)}
                          className="ledger-btn-secondary h-10 sm:h-9"
                        >
                          {isTesting ? 'Testing…' : 'Live test'}
                        </button>
                        <MenuButton
                          label={`More actions for ${source.name}`}
                          icon
                          items={rowMenuItems}
                        />
                      </div>
                    ) : null}
                  </div>

                  {/* SCIM provisioning row for external sources */}
                  {isExternal ? (
                    <div
                      data-testid={`scim-panel-${source.sourceId}`}
                      className="space-y-2 border-t border-line pt-3 text-small"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-ink">SCIM provisioning</span>
                          <StatusTag
                            label={
                              !source.scimEnabled
                                ? 'Off'
                                : !scimBaseUrl
                                  ? 'Not reachable'
                                  : source.scimTokenConfigured
                                    ? 'On'
                                    : 'Needs token'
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
                              onClick={() => copyValue(`scim-url-${source.sourceId}`, scimBaseUrl)}
                              title={scimBaseUrl}
                              className="inline-flex max-w-[280px] items-center gap-1 rounded-md border border-line bg-paper px-2 py-0.5 font-code text-caption text-mid hover:border-plot hover:text-plot"
                            >
                              {copiedKey === `scim-url-${source.sourceId}` ? (
                                <Check className="size-3 shrink-0 text-positive" aria-hidden="true" />
                              ) : (
                                <Copy className="size-3 shrink-0 text-muted" aria-hidden="true" />
                              )}
                              <span className="truncate">
                                {copiedKey === `scim-url-${source.sourceId}` ? 'Copied' : scimBaseUrl}
                              </span>
                            </button>
                          ) : null}
                        </div>

                        {canManageIdentity ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              data-testid={`toggle-scim-${source.sourceId}`}
                              disabled={scimBusySourceId === source.sourceId}
                              onClick={() => void handleToggleScim(source)}
                              className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                            >
                              {source.scimEnabled ? 'Turn off SCIM' : 'Turn on SCIM'}
                            </button>
                            <button
                              type="button"
                              data-testid={`btn-rotate-scim-token-${source.sourceId}`}
                              disabled={scimBusySourceId === source.sourceId}
                              onClick={() => void handleRotateScimToken(source)}
                              className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small"
                            >
                              {scimBusySourceId === source.sourceId
                                ? 'Generating…'
                                : source.scimTokenConfigured
                                  ? 'Rotate SCIM token'
                                  : 'Generate SCIM token'}
                            </button>
                          </div>
                        ) : null}
                      </div>

                      {!scimBaseUrl ? (
                        <p
                          data-testid={`scim-unreachable-${source.sourceId}`}
                          className="text-small text-muted"
                        >
                          {SCIM_UNREACHABLE_TEXT}
                        </p>
                      ) : null}

                      {revealedScimTokens[source.sourceId] ? (
                        <div
                          role="status"
                          data-testid={`scim-token-reveal-${source.sourceId}`}
                          className="space-y-2 rounded-lg border border-status-healthy-border bg-positive-soft/60 px-3.5 py-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-small font-semibold text-positive">
                              Copy this SCIM token now — it will not be shown again
                            </p>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`btn-copy-scim-token-${source.sourceId}`}
                                onClick={() =>
                                  copyValue(
                                    `scim-tok-${source.sourceId}`,
                                    revealedScimTokens[source.sourceId],
                                  )
                                }
                                className="ledger-btn-secondary h-8 px-2.5 text-caption"
                              >
                                {copiedKey === `scim-tok-${source.sourceId}` ? 'Copied' : 'Copy token'}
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
                                className="grid size-8 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
                              >
                                <X className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                          <code className="block overflow-x-auto rounded border border-status-healthy-border/70 bg-card px-2.5 py-1.5 text-caption text-ink select-all">
                            {revealedScimTokens[source.sourceId]}
                          </code>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}

        {/* Inline live test results */}
        {testingSourceId || inlineTestResult ? (
          <div data-testid="idp-hero-inline-live-test" className="mt-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-small font-semibold text-ink">
                Live test results{activeInlineSource ? ` — ${activeInlineSource.name}` : ''}
              </p>
              <button
                type="button"
                data-testid="btn-close-inline-live-test"
                onClick={() => setInlineTestResult(null)}
                className="ledger-btn-secondary h-8 px-2.5 text-caption"
              >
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
      </Section>

      {/* Cleanly organized disclosures for mappings, sync & rules, conflicts, and partner portals */}
      <AccessSignInDisclosures
        status={status}
        sources={sources}
        config={config}
        mappings={mappings}
        partners={partners}
        primaryOrgId={primaryOrg?.orgId ?? null}
        businessUnits={businessUnits}
        allTeamsFlat={allTeamsFlat}
        canManageIdentity={canManageIdentity}
        capabilities={capabilities}
        syncingSourceId={syncingSourceId}
        lastSyncResult={lastSyncResult}
        dryRunDrawerOpen={dryRunDrawerOpen}
        onCloseDryRunDrawer={() => setDryRunDrawerOpen(false)}
        onOpenDryRunDrawer={() => setDryRunDrawerOpen(true)}
        onRunSync={handleRunSync}
        onRefreshAll={() => loadData(true)}
        onOpenConnectDrawer={() => {
          setEditingSource(null);
          setSourceDrawerOpen(true);
        }}
      />

      {/* Setup wizard */}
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
        onApplied={() => loadData(true)}
      />

      {/* Edit / Add source drawer */}
      <AccessSourceDrawer
        open={sourceDrawerOpen}
        editingSource={editingSource}
        sources={sources}
        defaultRoleMode={activeRoleMode}
        scimBaseUrl={scimBaseUrl}
        canAddSaml={canAddSaml}
        onClose={() => setSourceDrawerOpen(false)}
        onSaved={() => loadData(true)}
      />

      {/* Remove source confirmation dialog */}
      {sourceToRemove ? (
        <Dialog
          title={`Remove "${sourceToRemove.name}"?`}
          busy={removingSource}
          onClose={() => setSourceToRemove(null)}
          testId="remove-source-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={removingSource}
                onClick={() => setSourceToRemove(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`btn-confirm-remove-source-${sourceToRemove.sourceId}`}
                disabled={removingSource}
                onClick={() => void handleConfirmRemoveSource()}
                className="ledger-btn-danger"
              >
                {removingSource ? 'Removing…' : 'Remove source'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            People will no longer be able to sign in or sync through{' '}
            <strong className="font-semibold text-ink">{sourceToRemove.name}</strong>. Existing
            accounts remain in the directory.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
