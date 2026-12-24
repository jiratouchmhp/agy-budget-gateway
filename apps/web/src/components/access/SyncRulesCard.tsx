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
import { Lock, RefreshCw, TriangleAlert, Users } from 'lucide-react';
import { updateIdpConfig, updateIdpSource, updateMultiIdpPolicies } from '../../api/client';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { FactList } from '../ui/Page';
import { FoldCard, Notice } from './controls';
import { useWhen } from './useWhen';

function describeAccountLinkingLabel(policy: AccountLinkingPolicy): string {
  return policy === 'verified_email'
    ? 'Verified email (one shared cap)'
    : 'Separate per sign-in source';
}

function describeConflictPolicyLabel(policy: MultiIdpConflictPolicy): string {
  switch (policy) {
    case 'source_priority':
      return 'Primary source wins';
    case 'highest_privilege':
      return 'Higher role wins';
    case 'manual_review':
      return 'Flag for manual review';
  }
}

function describeCrossSourceOffboardLabel(policy: CrossSourceOffboardPolicy): string {
  return policy === 'primary_authoritative'
    ? 'Offboard when removed from primary source'
    : 'Offboard only when absent from all sources';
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
}

/** How often people are synced, what happens when they leave, and whether passwords still work. */
export function SyncRulesCard({
  status,
  config,
  primarySource,
  hasExternalSource,
  canManageIdentity,
  offboardWarning,
  onRefreshAll,
  onAddSource,
}: SyncRulesProps) {
  const { pushToast } = useToast();
  const when = useWhen();
  const [open, setOpen] = useState(false);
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

  async function handleUpdateBootstrapRetired(retire: boolean) {
    if (!canManageIdentity || updatingAuthTransition) return;
    setUpdatingAuthTransition(true);
    try {
      await updateIdpConfig({ bootstrapAdminRetired: retire });
      setConfirmRetireLocalOpen(false);
      pushToast({
        variant: 'success',
        title: retire ? 'Passwords are off' : 'Passwords work again',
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
        title: 'Rules saved',
      });
      await onRefreshAll();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Unable to save rules.');
    } finally {
      setSavingPolicies(false);
    }
  }

  const passwordsOff = status.bootstrapAdminRetired || status.authMode === 'gcp_identity';
  const both = !passwordsOff && (status.ssoReady || hasExternalSource);
  const interval =
    status.syncIntervalMinutes ?? status.directorySync.syncIntervalMinutes ?? config?.syncIntervalMinutes ?? 15;
  const intervalChanged = Number(syncIntervalInput) !== interval;
  const offboarded = status.offboardedByIdpCount ?? status.directorySync.offboardedUsersCount;

  return (
    <>
      <FoldCard
        testId="disclosure-sync-settings"
        icon={RefreshCw}
        tone={offboardWarning ? 'warn' : 'blue'}
        title="Sync and offboarding"
        finding={
          hasExternalSource
            ? `Every **${interval} min** · auto-offboard ${autoOffboardInput ? 'on' : 'off'}.`
            : 'Managed by hand.'
        }
        open={open}
        onToggle={setOpen}
      >
        {offboardWarning ? (
          <div className="mb-4">
            <Notice tone="warn" icon={TriangleAlert} role="alert" testId="identity-circuit-breaker-warning">
              <strong className="font-semibold">Automatic offboarding is paused.</strong> {offboardWarning}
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
                      : 'By hand',
                },
                { label: 'Offboarded so far', value: countOf(offboarded, 'person', 'people') },
              ]}
            />
            {canManageIdentity ? (
              <>
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <label htmlFor="identity-sync-interval-input" className="ledger-label">
                      Minutes between syncs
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
                  Offboard people and revoke their keys when they leave the directory
                </label>
              </>
            ) : null}
          </section>

          <section className="space-y-3" data-testid="idp-multi-governance-strip">
            <div className="flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-body font-semibold text-secondary-ink">
                <Users className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                People in two sources
              </h3>
              {canManageIdentity ? (
                <button type="button" data-testid="btn-edit-multi-idp-rules" onClick={openPoliciesDrawer} className="ledger-btn-secondary ledger-btn-sm">
                  Edit rules
                </button>
              ) : null}
            </div>
            <dl className="divide-y divide-line">
              {[
                ['Accounts', describeAccountLinkingLabel(status.multiIdpPolicies.accountLinkingPolicy)],
                ['When they disagree', describeConflictPolicyLabel(status.multiIdpPolicies.multiIdpConflictPolicy)],
                ['When someone leaves', describeCrossSourceOffboardLabel(status.multiIdpPolicies.crossSourceOffboardPolicy)],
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
              Passwords
            </h3>
            <p className="text-small text-mid">
              {passwordsOff
                ? 'Off. Everyone uses single sign-on.'
                : both
                  ? status.adminSsoVerified
                    ? `Passwords and single sign-on both work. ${status.lastVerifiedAdminSsoEmail ?? 'An organization admin'} has tested single sign-on.`
                    : 'Passwords and single sign-on both work. An organization admin has to use single sign-on once before you can turn passwords off.'
                  : 'Everyone signs in with a password. You can connect a sign-in source at any time.'}
            </p>
            {canManageIdentity ? (
              <div className="flex flex-wrap gap-2">
                {!passwordsOff && !both ? (
                  <button type="button" data-testid="btn-transition-connect-idp" onClick={onAddSource} className="ledger-btn-secondary">
                    Add a sign-in source
                  </button>
                ) : null}
                {both ? (
                  <button
                    type="button"
                    data-testid="btn-retire-local-password"
                    disabled={!status.adminSsoVerified || updatingAuthTransition}
                    onClick={() => setConfirmRetireLocalOpen(true)}
                    className="ledger-btn-secondary"
                  >
                    Turn passwords off
                  </button>
                ) : null}
                {passwordsOff && status.authMode !== 'gcp_identity' ? (
                  <button
                    type="button"
                    data-testid="btn-reenable-hybrid"
                    disabled={updatingAuthTransition}
                    onClick={() => void handleUpdateBootstrapRetired(false)}
                    className="ledger-btn-secondary"
                  >
                    {updatingAuthTransition ? 'Updating…' : 'Turn passwords on again'}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        </div>
      </FoldCard>

      <SlideOverDrawer
        open={policiesDrawerOpen}
        onClose={() => !savingPolicies && setPoliciesDrawerOpen(false)}
        title="People in two sources"
        subtitle="What happens when someone is in more than one sign-in source."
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

      {confirmRetireLocalOpen ? (
        <Dialog
          title="Turn passwords off?"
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
            Nobody can sign in with a password any more. People sign in
            only through your sign-in source.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
