import { useEffect, useState } from 'react';
import {
  countOf,
  type AccountLinkingPolicy,
  type CrossSourceOffboardPolicy,
  type IdpConfig,
  type IdpProvider,
  type IdpSourceConfig,
  type IdpStatusSummary,
  type MultiIdpConflictPolicy,
} from '@agy/shared';
import { CircleAlert, RefreshCw, TriangleAlert, Users } from 'lucide-react';
import { updateIdpConfig, updateIdpSource, updateMultiIdpPolicies } from '../../api/client';
import {
  isCircuitBreakerPausedWarning,
  sanitizeCircuitBreakerWarning,
} from '../people/offboardingMeta';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';
import { FactList } from '../ui/Page';
import { FoldCard, Notice } from './controls';
import { useWhen } from './useWhen';

export const AUTO_OFFBOARD_UNSUPPORTED_LABEL = 'Sign in again every 30 days';
export const AUTO_OFFBOARD_UNSUPPORTED_NOTE =
  'Automatic removal needs Google, Entra ID, Okta with a token, or SCIM. Devices stay active for at most 30 days between sign-ins.';

const MAX_SYNC_ERROR_CHARS = 240;

export interface AutoOffboardingSourceInput {
  provider?: IdpProvider | string | null;
  enabled?: boolean;
  isPrimary?: boolean;
  autoOffboardEnabled?: boolean;
  oidcIssuerUrl?: string | null;
  tenantOrDomain?: string | null;
  clientSecretRef?: string | null;
  directoryApiMode?: string | null;
  scimEnabled?: boolean;
  scimTokenConfigured?: boolean;
  supportsAutoOffboarding?: boolean;
}

export type AutoOffboardingResolution =
  | { local: true; supported: false; mode: 'local' }
  | { local: false; supported: false; mode: 'reauth_30d' }
  | { local: false; supported: true; mode: 'directory_sync' | 'scim' };

export interface DirectorySyncFailure {
  failedAt: string | null;
  error: string | null;
}

type OptionalAutoOffboarding = { supportsAutoOffboarding?: boolean };

function isLocalProviderName(provider: IdpProvider | string | null | undefined): boolean {
  const norm = String(provider ?? '').trim().toLowerCase();
  return !norm || norm === 'standalone_local' || norm === 'self_serve';
}

/** Returns true when `issuerUrl` is an HTTPS Okta issuer URL matching backend directory sync rules. */
export function isOktaIssuerUrl(issuerUrl: string | null | undefined): boolean {
  const trimmed = (issuerUrl ?? '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'okta.com' ||
      host.endsWith('.okta.com') ||
      host === 'oktapreview.com' ||
      host.endsWith('.oktapreview.com') ||
      host === 'okta-emea.com' ||
      host.endsWith('.okta-emea.com') ||
      host === 'okta-gov.com' ||
      host.endsWith('.okta-gov.com')
    );
  } catch {
    return false;
  }
}

/**
 * Resolves whether the active external identity provider supports automatic offboarding.
 * Uses the API's `supportsAutoOffboarding` flag when present, otherwise checks for Google,
 * Entra ID, Okta with a configured API token reference, or SCIM with a configured token.
 */
export function resolveProviderAutoOffboarding(params: {
  provider?: IdpProvider | string | null;
  explicit?: boolean;
  primarySource?: AutoOffboardingSourceInput | null;
  primaryStatus?: AutoOffboardingSourceInput | null;
  sources?: readonly AutoOffboardingSourceInput[];
  config?: AutoOffboardingSourceInput | null;
}): AutoOffboardingResolution {
  const primaryActive =
    params.primarySource &&
    params.primarySource.enabled !== false &&
    !isLocalProviderName(params.primarySource.provider)
      ? params.primarySource
      : null;
  const fallbackSource =
    (params.sources ?? []).find(
      (s) => s.isPrimary && s.enabled !== false && !isLocalProviderName(s.provider),
    ) ??
    (params.sources ?? []).find((s) => s.enabled !== false && !isLocalProviderName(s.provider)) ??
    null;
  const candidate = primaryActive ?? fallbackSource;
  const statusHint =
    params.primaryStatus && !isLocalProviderName(params.primaryStatus.provider)
      ? params.primaryStatus
      : null;

  const effectiveProvider =
    candidate?.provider ?? statusHint?.provider ?? params.provider ?? params.config?.provider;
  if (isLocalProviderName(effectiveProvider)) {
    return { local: true, supported: false, mode: 'local' };
  }

  const norm = String(effectiveProvider).trim().toLowerCase();
  const isGoogleOrEntra =
    norm === 'gcp_cloud_identity' || norm === 'google' || norm === 'entra_id' || norm === 'entra';
  const issuer =
    candidate?.oidcIssuerUrl ??
    params.config?.oidcIssuerUrl ??
    (candidate?.tenantOrDomain?.startsWith('http') ? candidate.tenantOrDomain : null) ??
    (statusHint?.tenantOrDomain?.startsWith('http') ? statusHint.tenantOrDomain : null);
  const hasOktaToken = Boolean(
    candidate?.clientSecretRef?.trim() || params.config?.clientSecretRef?.trim(),
  );
  const isOktaProvider =
    norm === 'okta' ||
    isOktaIssuerUrl(issuer) ||
    (candidate?.directoryApiMode ?? '').trim().toLowerCase() === 'okta';
  const isSyncable =
    isGoogleOrEntra || ((norm === 'generic_oidc' || norm === 'okta') && isOktaProvider && hasOktaToken);

  const scimEnabled = candidate?.scimEnabled ?? statusHint?.scimEnabled ?? false;
  const scimTokenConfigured =
    candidate?.scimTokenConfigured ?? statusHint?.scimTokenConfigured ?? false;
  const hasScim = scimEnabled === true && scimTokenConfigured === true;

  const explicit =
    typeof candidate?.supportsAutoOffboarding === 'boolean'
      ? candidate.supportsAutoOffboarding
      : typeof statusHint?.supportsAutoOffboarding === 'boolean'
        ? statusHint.supportsAutoOffboarding
        : typeof params.explicit === 'boolean'
          ? params.explicit
          : typeof params.config?.supportsAutoOffboarding === 'boolean'
            ? params.config.supportsAutoOffboarding
            : undefined;

  if (explicit !== undefined) {
    return explicit
      ? {
          local: false,
          supported: true,
          mode: isSyncable || (isOktaProvider && !hasScim) ? 'directory_sync' : 'scim',
        }
      : { local: false, supported: false, mode: 'reauth_30d' };
  }
  if (isSyncable) {
    return { local: false, supported: true, mode: 'directory_sync' };
  }
  if (hasScim) {
    return { local: false, supported: true, mode: 'scim' };
  }
  return { local: false, supported: false, mode: 'reauth_30d' };
}

function cleanSyncError(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  if (trimmed.length <= MAX_SYNC_ERROR_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_SYNC_ERROR_CHARS - 1).trimEnd()}…`;
}

function isFailureActive(
  failedAt: string | null | undefined,
  lastSyncAt: string | null | undefined,
): boolean {
  if (!failedAt) return false;
  const failedMs = Date.parse(failedAt);
  if (!Number.isFinite(failedMs)) return false;
  if (!lastSyncAt) return true;
  const syncMs = Date.parse(lastSyncAt);
  if (!Number.isFinite(syncMs)) return true;
  return failedMs >= syncMs;
}

/** Returns the active directory sync read failure when newer than the last successful sync. */
export function resolveDirectorySyncFailure(params: {
  status: IdpStatusSummary;
  config: IdpConfig | null;
  primarySource: IdpSourceConfig | null;
}): DirectorySyncFailure | null {
  const { status, config, primarySource } = params;
  const primaryStatus = primarySource
    ? status.sources.find((s) => s.sourceId === primarySource.sourceId)
    : undefined;
  const primaryLastSyncAt =
    primarySource?.lastSyncAt ??
    primaryStatus?.lastSyncAt ??
    status.directorySync.lastSyncAt ??
    config?.lastSyncAt ??
    null;

  const primaryFailedAt =
    primarySource?.lastSyncFailedAt ?? primaryStatus?.lastSyncFailedAt ?? null;
  const primaryError = primarySource?.lastSyncError ?? primaryStatus?.lastSyncError ?? null;
  if (isFailureActive(primaryFailedAt, primarySource?.lastSyncAt ?? primaryStatus?.lastSyncAt ?? null)) {
    return { failedAt: primaryFailedAt, error: cleanSyncError(primaryError) };
  }

  if (isFailureActive(status.directorySync.lastSyncFailedAt, primaryLastSyncAt)) {
    return {
      failedAt: status.directorySync.lastSyncFailedAt ?? null,
      error: cleanSyncError(status.directorySync.lastSyncError),
    };
  }

  if (isFailureActive(config?.lastSyncFailedAt, primaryLastSyncAt)) {
    return {
      failedAt: config?.lastSyncFailedAt ?? null,
      error: cleanSyncError(config?.lastSyncError),
    };
  }

  if (!primaryLastSyncAt) {
    const bareError = cleanSyncError(
      primaryError ?? status.directorySync.lastSyncError ?? config?.lastSyncError,
    );
    if (bareError) {
      return { failedAt: null, error: bareError };
    }
  }

  for (const source of status.sources) {
    if (!source.enabled || isLocalProviderName(source.provider)) continue;
    if (primarySource && source.sourceId === primarySource.sourceId) continue;
    if (isFailureActive(source.lastSyncFailedAt, source.lastSyncAt)) {
      return {
        failedAt: source.lastSyncFailedAt ?? null,
        error: cleanSyncError(source.lastSyncError),
      };
    }
  }

  return null;
}

function describeAccountLinkingLabel(policy: AccountLinkingPolicy): string {
  return policy === 'verified_email'
    ? 'Verified email (shared spending limit)'
    : 'Separate per identity provider';
}

function describeConflictPolicyLabel(policy: MultiIdpConflictPolicy): string {
  switch (policy) {
    case 'source_priority':
      return 'Primary provider wins';
    case 'highest_privilege':
      return 'Higher role wins';
    case 'manual_review':
      return 'Flag for manual review';
  }
}

function describeCrossSourceOffboardLabel(policy: CrossSourceOffboardPolicy): string {
  return policy === 'primary_authoritative'
    ? 'Offboard when removed from primary provider'
    : 'Offboard only when absent from all providers';
}

export interface SyncRulesProps {
  status: IdpStatusSummary;
  config: IdpConfig | null;
  primarySource: IdpSourceConfig | null;
  hasExternalSource: boolean;
  canManageIdentity: boolean;
  offboardWarning: string | null;
  onRefreshAll: () => Promise<void>;
  onAddSource: () => void;
  /** Opens the dry-run sync preview drawer so the admin can explicitly confirm a circuit-breaker override. */
  onReviewOverride?: () => void;
  /** Optional initial expanded state (useful when an offboarding pause needs attention or in tests). */
  defaultOpen?: boolean;
}

/** How often people are synced and how multi-source accounts are reconciled. */
export function SyncRulesCard({
  status,
  config,
  primarySource,
  hasExternalSource,
  canManageIdentity,
  offboardWarning,
  onRefreshAll,
  onReviewOverride,
  defaultOpen = false,
}: SyncRulesProps) {
  const { pushToast } = useToast();
  const when = useWhen();
  const [open, setOpen] = useState(defaultOpen);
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

  const [policiesDrawerOpen, setPoliciesDrawerOpen] = useState(false);
  const [accountLinkingPolicy, setAccountLinkingPolicy] =
    useState<AccountLinkingPolicy>('verified_email');
  const [multiIdpConflictPolicy, setMultiIdpConflictPolicy] =
    useState<MultiIdpConflictPolicy>('source_priority');
  const [crossSourceOffboardPolicy, setCrossSourceOffboardPolicy] =
    useState<CrossSourceOffboardPolicy>('primary_authoritative');
  const [savingPolicies, setSavingPolicies] = useState(false);
  const [policiesError, setPoliciesError] = useState<string | null>(null);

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
        title: 'Rules saved',
      });
      await onRefreshAll();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Unable to save rules.');
    } finally {
      setSavingPolicies(false);
    }
  }

  const interval =
    status.syncIntervalMinutes ?? status.directorySync.syncIntervalMinutes ?? config?.syncIntervalMinutes ?? 15;
  const intervalChanged = Number(syncIntervalInput) !== interval;
  const offboarded = status.offboardedByIdpCount ?? status.directorySync.offboardedUsersCount;
  const cleanOffboardWarning = offboardWarning
    ? sanitizeCircuitBreakerWarning(offboardWarning)
    : null;
  const canOverridePause = isCircuitBreakerPausedWarning(offboardWarning);

  const primaryStatus = primarySource
    ? status.sources.find((s) => s.sourceId === primarySource.sourceId)
    : undefined;
  const offboarding = resolveProviderAutoOffboarding({
    provider: primarySource?.provider ?? status.activeProvider,
    explicit: (status as IdpStatusSummary & OptionalAutoOffboarding).supportsAutoOffboarding,
    primarySource: primarySource as (IdpSourceConfig & OptionalAutoOffboarding) | null,
    primaryStatus: primaryStatus as AutoOffboardingSourceInput | undefined,
    sources: status.sources as AutoOffboardingSourceInput[],
    config: config as (IdpConfig & OptionalAutoOffboarding) | null,
  });
  const showNoAutoOffboard = hasExternalSource && !offboarding.local && !offboarding.supported;
  const syncFailure = hasExternalSource
    ? resolveDirectorySyncFailure({ status, config, primarySource })
    : null;
  const failureHeadline = syncFailure
    ? syncFailure.failedAt
      ? `Directory could not be read since ${when.time(syncFailure.failedAt)}.`
      : 'Directory could not be read.'
    : null;

  const foldFinding = !hasExternalSource
    ? 'Manual management.'
    : failureHeadline
      ? failureHeadline
      : showNoAutoOffboard
        ? `Offboarding: ${AUTO_OFFBOARD_UNSUPPORTED_LABEL}.`
        : offboarding.mode === 'scim'
          ? 'Offboarding managed with SCIM.'
          : `Every **${interval} min** · auto-offboard ${autoOffboardInput ? 'on' : 'off'}${offboardWarning ? ' · offboarding paused' : ''}.`;

  return (
    <>
      <div data-span="12" data-wide="" className="space-y-3">
        {syncFailure && failureHeadline ? (
          <Notice
            tone="bad"
            icon={CircleAlert}
            role="alert"
            testId="directory-sync-error-banner"
          >
            <strong className="font-semibold">{failureHeadline}</strong>
            <span className="mt-0.5 block break-words text-mid">
              {syncFailure.error ??
                'Check directory credentials and permissions, then run a sync.'}
            </span>
          </Notice>
        ) : null}
        <FoldCard
          testId="disclosure-sync-settings"
          icon={RefreshCw}
          tone={syncFailure ? 'bad' : offboardWarning || showNoAutoOffboard ? 'warn' : 'blue'}
          title="Sync and offboarding"
          badge={
            syncFailure ? (
              <Chip tone="bad" icon={CircleAlert}>
                Could not read directory
              </Chip>
            ) : undefined
          }
          finding={foldFinding}
          open={open}
          onToggle={setOpen}
        >
        {cleanOffboardWarning ? (
          <div className="mb-4">
            <Notice
              tone="warn"
              icon={TriangleAlert}
              role="alert"
              testId="identity-circuit-breaker-warning"
              action={
                canManageIdentity && canOverridePause && onReviewOverride ? (
                  <button
                    type="button"
                    data-testid="btn-review-offboard-override"
                    onClick={onReviewOverride}
                    className="ledger-btn-secondary ledger-btn-sm shrink-0"
                  >
                    Review &amp; confirm override
                  </button>
                ) : undefined
              }
            >
              <strong className="font-semibold">Automatic offboarding is paused.</strong>{' '}
              {cleanOffboardWarning}
            </Notice>
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-x-10 gap-y-7 lg:grid-cols-12">
          <section className="space-y-3 lg:col-span-6">
            <h3 className="flex items-center gap-2 text-body font-semibold text-secondary-ink">
              <RefreshCw className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Directory sync
            </h3>
            <FactList
              items={[
                { label: 'Last sync', value: when.ago(status.directorySync.lastSyncAt) },
                {
                  label: showNoAutoOffboard ? 'Offboarding' : 'Next sync',
                  value: !hasExternalSource
                    ? 'Manual'
                    : showNoAutoOffboard
                      ? AUTO_OFFBOARD_UNSUPPORTED_LABEL
                      : status.nextScheduledSyncAt
                        ? Date.parse(status.nextScheduledSyncAt) > Date.now()
                          ? when.ago(status.nextScheduledSyncAt)
                          : 'Due now'
                        : offboarding.mode === 'scim'
                          ? 'Via SCIM'
                          : `Every ${interval} min`,
                },
                { label: 'Offboarded by IdP', value: countOf(offboarded, 'user', 'users') },
              ]}
            />
            {canManageIdentity ? (
              <>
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
                      className="ledger-input w-32 font-mono-tabular"
                    />
                  </div>
                  {intervalChanged ? (
                    <button
                      type="button"
                      data-testid="btn-save-sync-interval"
                      disabled={savingAutoSync}
                      onClick={() => void handleSaveAutoSync()}
                      className="ledger-btn-secondary"
                    >
                      {savingAutoSync ? 'Saving…' : 'Save'}
                    </button>
                  ) : null}
                </div>
                <label className="flex items-start gap-2.5 text-small text-ink">
                  <input
                    type="checkbox"
                    id="toggle-auto-offboard"
                    data-testid="toggle-auto-offboard"
                    checked={autoOffboardInput}
                    disabled={savingAutoSync}
                    onChange={(e) => {
                      setAutoOffboardInput(e.target.checked);
                      void handleSaveAutoSync(syncIntervalInput, e.target.checked);
                    }}
                    className="mt-0.5 size-4 shrink-0 accent-plot"
                  />
                  Automatically offboard users and revoke keys when removed from the directory
                </label>
              </>
            ) : null}
          </section>

          <section className="space-y-3 lg:col-span-6" data-testid="idp-multi-governance-strip">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-body font-semibold text-secondary-ink">
                <Users className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                Multi-provider policies
              </h3>
              {canManageIdentity ? (
                <button type="button" data-testid="btn-edit-multi-idp-rules" onClick={openPoliciesDrawer} className="ledger-btn-secondary ledger-btn-sm">
                  Edit policies
                </button>
              ) : null}
            </div>
            <dl className="divide-y divide-line">
              {[
                ['Account linking', describeAccountLinkingLabel(status.multiIdpPolicies.accountLinkingPolicy)],
                ['Conflict resolution', describeConflictPolicyLabel(status.multiIdpPolicies.multiIdpConflictPolicy)],
                ['Cross-provider offboarding', describeCrossSourceOffboardLabel(status.multiIdpPolicies.crossSourceOffboardPolicy)],
              ].map(([label, value]) => (
                <div key={label} className="py-2">
                  <dt className="text-caption text-muted">{label}</dt>
                  <dd className="text-small font-medium text-ink">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      </FoldCard>
        {showNoAutoOffboard ? (
          <Notice tone="warn" icon={TriangleAlert} testId="sync-no-auto-offboard-note">
            {AUTO_OFFBOARD_UNSUPPORTED_NOTE}
          </Notice>
        ) : null}
      </div>

      <SlideOverDrawer
        open={policiesDrawerOpen}
        onClose={() => !savingPolicies && setPoliciesDrawerOpen(false)}
        title="Multi-provider policies"
        subtitle="Control how users present in multiple identity providers are linked, reconciled, and offboarded."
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
              Conflict resolution
            </label>
            <select
              id="policy-conflict-precedence"
              data-testid="policy-conflict-precedence"
              value={multiIdpConflictPolicy}
              onChange={(e) => setMultiIdpConflictPolicy(e.target.value as MultiIdpConflictPolicy)}
              className="ledger-input"
            >
              <option value="source_priority">Primary or higher-priority provider wins</option>
              <option value="highest_privilege">Keep the higher role</option>
              <option value="manual_review">Flag for manual admin review</option>
            </select>
          </div>

          <div>
            <label htmlFor="policy-cross-offboard" className="ledger-label">
              Cross-provider offboarding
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
                Offboard when removed from primary provider; unlink secondary only
              </option>
              <option value="all_sources_absent">
                Offboard only when absent from every enabled provider
              </option>
            </select>
          </div>
        </form>
      </SlideOverDrawer>
    </>
  );
}
