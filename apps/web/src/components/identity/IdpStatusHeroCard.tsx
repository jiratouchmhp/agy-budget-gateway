import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountLinkingPolicy,
  CrossSourceOffboardPolicy,
  IdpLiveTestResponse,
  IdpLiveTestStatus,
  IdpOverallStatus,
  IdpProvider,
  IdpSourceConfig,
  IdpSourceStatusItem,
  IdpStatusSummary,
  MultiIdpConflictPolicy,
} from '@agy/shared';
import {
  Activity,
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Database,
  Globe,
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { StatusTag } from '../StatusTag';
import { PrelineEmptyState } from '../preline/PrelinePrimitives';
import {
  formatAuthModeLabel,
  formatDateTime,
  formatIdpProviderLabel,
  formatRelativeTime,
  pluralize,
} from '../../utils/format';
import { IdpLiveTestChecklist } from './IdpLiveTestChecklist';

export type IdpWizardLaunchMode =
  | { type: 'add' }
  | { type: 'edit'; source: IdpSourceConfig; initialStep?: 1 | 2 | 3 | 4 };

export interface IdpStatusHeroCardProps {
  status: IdpStatusSummary;
  sources: IdpSourceConfig[];
  canManageIdentity: boolean;
  testingSourceId: string | null;
  syncingSourceId: string | null;
  inlineTestResult: { sourceId: string; result: IdpLiveTestResponse } | null;
  onCloseInlineTest: () => void;
  onLaunchWizard: (mode: IdpWizardLaunchMode) => void;
  onRunLiveTest: (source: IdpSourceConfig) => void;
  onRunSync: (sourceId?: string) => void;
  onSetPrimarySource: (source: IdpSourceConfig) => void;
  onDeleteSource: (source: IdpSourceConfig) => void;
  onOpenPoliciesDrawer: () => void;
}

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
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
    case 'saml_sso':
      return <Globe className="h-4 w-4 text-plot" strokeWidth={1.75} />;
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

export function IdpStatusHeroCard({
  status,
  sources,
  canManageIdentity,
  testingSourceId,
  syncingSourceId,
  inlineTestResult,
  onCloseInlineTest,
  onLaunchWizard,
  onRunLiveTest,
  onRunSync,
  onSetPrimarySource,
  onDeleteSource,
  onOpenPoliciesDrawer,
}: IdpStatusHeroCardProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  function handleCopy(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  }

  const statusBySourceId = useMemo(
    () => new Map(status.sources.map((item) => [item.sourceId, item])),
    [status.sources],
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

  const primarySource = useMemo(
    () => sortedSources.find((s) => s.isPrimary) ?? sortedSources[0] ?? null,
    [sortedSources],
  );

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

  const activeInlineSource = useMemo(() => {
    const targetId = testingSourceId ?? inlineTestResult?.sourceId ?? null;
    if (!targetId) return null;
    return sources.find((s) => s.sourceId === targetId) ?? null;
  }, [testingSourceId, inlineTestResult, sources]);

  const showInlineChecklist = Boolean(testingSourceId || inlineTestResult);

  function handlePrimarySetupClick() {
    if (isNotConfigured && primarySource) {
      onLaunchWizard({ type: 'edit', source: primarySource, initialStep: 1 });
      return;
    }
    onLaunchWizard({ type: 'add' });
  }

  function handleFixInWizard() {
    const failingItem = status.sources.find(
      (item) => item.overallStatus === 'not_configured' || item.overallStatus === 'action_required',
    );
    const targetSource =
      (failingItem ? sources.find((s) => s.sourceId === failingItem.sourceId) : null) ??
      primarySource;

    if (!targetSource) {
      onLaunchWizard({ type: 'add' });
      return;
    }
    const targetStatus = statusBySourceId.get(targetSource.sourceId);
    const initialStep: 1 | 2 | 3 =
      targetStatus?.overallStatus === 'not_configured' ? 2 : 3;
    onLaunchWizard({ type: 'edit', source: targetSource, initialStep });
  }

  return (
    <section
      data-testid="idp-status-hero-card"
      className="overflow-hidden rounded-xl border border-line bg-card shadow-2xs"
    >
      {/* 1. Preline Admin Connected Integration Header Bar */}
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
              {hasExternalEnabledSource ? (
                <button
                  type="button"
                  id="btn-hero-sync-all"
                  data-testid="btn-hero-sync-all"
                  disabled={Boolean(syncingSourceId)}
                  onClick={() => onRunSync()}
                  className="ledger-btn-secondary"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${syncingSourceId === 'all' ? 'animate-spin' : ''}`}
                    strokeWidth={1.75}
                  />
                  {syncingSourceId === 'all' ? 'Syncing…' : 'Sync All'}
                </button>
              ) : null}
              <button
                type="button"
                id="btn-hero-connect-idp"
                data-testid="btn-hero-connect-idp"
                onClick={handlePrimarySetupClick}
                className="ledger-btn-primary"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                {isNotConfigured ? 'Set Up IdP' : 'Connect IdP'}
              </button>
            </>
          ) : (
            <StatusTag label="MANAGED BY ORG ADMINS" tone="neutral" mono />
          )}
        </div>
      </div>

      {/* 2. 4-Column Preline Admin Connected Profile KPI Strip */}
      <div className="grid grid-cols-1 divide-y divide-line border-b border-line bg-paper/70 sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        {/* KPI 1: Sign-In & Auth */}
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

        {/* KPI 2: Directory Sync */}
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

        {/* KPI 3: Group Rules */}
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

        {/* KPI 4: Managed Users */}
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

      {/* 3. Conditional Action Required Strip */}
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

      {/* 4. Connected Identity Providers List (Preline Admin account-integrations rows) */}
      <div className="divide-y divide-line" data-testid="idp-sources-list">
        {sortedSources.length === 0 ? (
          <PrelineEmptyState
            title="No identity provider sources registered"
            description="Connect Google Cloud Identity, Microsoft Entra ID, Generic OIDC, or Standalone Local using the guided setup wizard."
            actionLabel={canManageIdentity ? 'Set Up IdP' : undefined}
            onAction={canManageIdentity ? handlePrimarySetupClick : undefined}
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
            const isConfirmingRemove = confirmRemoveId === source.sourceId;
            const canRemove =
              canManageIdentity && !source.isPrimary && sortedSources.length > 1;
            const canSetPrimary = canManageIdentity && !source.isPrimary;
            const canSyncSource =
              canManageIdentity && source.enabled && !isStandaloneProvider(source.provider);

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
                {/* Left: Provider identity, status, tenant/domain, copyable target & timestamps */}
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
                          onClick={() => handleCopy(copyTarget.key, copyTarget.value)}
                          title={`Copy ${copyTarget.label}: ${copyTarget.value}`}
                          className="inline-flex max-w-[290px] items-center gap-1 rounded-md border border-line bg-well/60 px-2 py-0.5 font-mono-tabular text-[10.5px] text-mid transition-colors hover:border-plot hover:bg-card hover:text-plot"
                        >
                          {copiedKey === copyTarget.key ? (
                            <Check className="h-3 w-3 shrink-0 text-positive" strokeWidth={2} />
                          ) : (
                            <Copy className="h-3 w-3 shrink-0 text-muted" strokeWidth={1.75} />
                          )}
                          <span className="truncate">
                            {copiedKey === copyTarget.key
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
                    </div>
                  </div>
                </div>

                {/* Right: Inline Row Actions */}
                {canManageIdentity ? (
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 lg:justify-end">
                    <button
                      type="button"
                      data-testid={`btn-live-test-source-${source.sourceId}`}
                      disabled={Boolean(testingSourceId)}
                      onClick={() => onRunLiveTest(source)}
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
                        onLaunchWizard({ type: 'edit', source, initialStep: 2 })
                      }
                      className="ledger-btn-secondary h-8 px-2.5 text-xs"
                    >
                      <Settings className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} />
                      Configure
                    </button>

                    {canSyncSource ? (
                      <button
                        type="button"
                        data-testid={`btn-sync-source-${source.sourceId}`}
                        disabled={Boolean(syncingSourceId)}
                        onClick={() => onRunSync(source.sourceId)}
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
                        onClick={() => onSetPrimarySource(source)}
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
                              setConfirmRemoveId(null);
                              onDeleteSource(source);
                            }}
                            className="rounded-lg bg-red-600 px-2.5 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500"
                          >
                            Remove
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmRemoveId(null)}
                            className="rounded-lg border border-line bg-card px-2 py-1.5 text-[11px] text-mid hover:bg-well"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          data-testid={`btn-remove-source-${source.sourceId}`}
                          onClick={() => setConfirmRemoveId(source.sourceId)}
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

      {/* 5. Inline Live Test Checklist Panel (expands cleanly on demand) */}
      {showInlineChecklist ? (
        <div
          data-testid="idp-hero-inline-live-test"
          className="border-t border-line bg-paper/70 px-5 py-4 space-y-2.5"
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
              onClick={onCloseInlineTest}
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
              activeInlineSource ? () => onRunLiveTest(activeInlineSource) : undefined
            }
            compact
          />
        </div>
      ) : null}

      {/* 6. Compact Multi-IdP User Lifecycle Governance Footer Strip */}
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
            onClick={onOpenPoliciesDrawer}
            className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
          >
            <SlidersHorizontal className="h-3 w-3 text-mid" strokeWidth={1.75} />
            Edit Multi-IdP Rules
          </button>
        ) : null}
      </div>
    </section>
  );
}
