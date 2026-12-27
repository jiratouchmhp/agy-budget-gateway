import { useEffect, useState } from 'react';
import {
  countOf,
  type AccountLinkingPolicy,
  type CrossSourceOffboardPolicy,
  type IdpConfig,
  type IdpSourceConfig,
  type IdpStatusSummary,
  type MultiIdpConflictPolicy,
} from '@agy/shared';
import { ArrowUp, Lock, RefreshCw, TriangleAlert, Users } from 'lucide-react';
import { updateIdpConfig, updateIdpSource, updateMultiIdpPolicies } from '../../api/client';
import {
  isCircuitBreakerPausedWarning,
  sanitizeCircuitBreakerWarning,
} from '../people/offboardingMeta';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { FactList } from '../ui/Page';
import { FoldCard, Notice } from './controls';
import { useWhen } from './useWhen';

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

  function scrollToAuthPosture() {
    document.getElementById('auth-posture-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const passwordsOff =
    status.localAuthEnabled === false ||
    status.bootstrapAdminRetired ||
    status.authMode === 'gcp_identity';
  const both = !passwordsOff && (status.ssoReady || hasExternalSource);
  const interval =
    status.syncIntervalMinutes ?? status.directorySync.syncIntervalMinutes ?? config?.syncIntervalMinutes ?? 15;
  const intervalChanged = Number(syncIntervalInput) !== interval;
  const offboarded = status.offboardedByIdpCount ?? status.directorySync.offboardedUsersCount;
  const cleanOffboardWarning = offboardWarning
    ? sanitizeCircuitBreakerWarning(offboardWarning)
    : null;
  const canOverridePause = isCircuitBreakerPausedWarning(offboardWarning);

  return (
    <>
      <FoldCard
        testId="disclosure-sync-settings"
        icon={RefreshCw}
        tone={offboardWarning ? 'warn' : 'blue'}
        title="Sync and offboarding"
        finding={
          hasExternalSource
            ? `Every **${interval} min** · auto-offboard ${autoOffboardInput ? 'on' : 'off'}${offboardWarning ? ' · offboarding paused' : ''}.`
            : 'Manual management.'
        }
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
        <div className="grid gap-x-10 gap-y-7 lg:grid-cols-3">
          <section className="space-y-3">
            <h3 className="flex items-center gap-2 text-body font-semibold text-secondary-ink">
              <RefreshCw className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Directory sync
            </h3>
            <FactList
              items={[
                { label: 'Last sync', value: when.ago(status.directorySync.lastSyncAt) },
                {
                  label: 'Next sync',
                  value: status.nextScheduledSyncAt
                    ? Date.parse(status.nextScheduledSyncAt) > Date.now()
                      ? when.ago(status.nextScheduledSyncAt)
                      : 'Due now'
                    : hasExternalSource
                      ? `Every ${interval} min`
                      : 'Manual',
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

          <section className="space-y-3" data-testid="idp-multi-governance-strip">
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

          <section className="space-y-3">
            <h3 className="flex items-center gap-2 text-body font-semibold text-secondary-ink">
              <Lock className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
              Platform passwords
            </h3>
            <p className="text-small text-mid">
              {passwordsOff
                ? 'Off — corporate single sign-on is enforced. Manage rollback and auto-redirect in the Sign-in posture card above.'
                : both
                  ? 'Hybrid mode — corporate SSO and platform passwords both work. Complete live SSO verification and cut over in the Sign-in posture card above.'
                  : 'Platform sign-in is active. Connect an identity provider in the Sign-in posture card above whenever ready.'}
            </p>
            <button
              type="button"
              data-testid="btn-jump-to-auth-posture"
              onClick={scrollToAuthPosture}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <ArrowUp className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Manage in Sign-in posture
            </button>
          </section>
        </div>
      </FoldCard>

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
