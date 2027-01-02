import type { IdpProvider, UserRole, UserStatus } from '@agy/shared';
import { Plus, ShieldOff, TriangleAlert, X } from 'lucide-react';
import { Dialog } from '../../ui/Dialog';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { PasswordField } from './PasswordField';
import { isLocalIdpProvider, type EntityDrawerState, type EntityForm } from './useEntityForm';

const PLAIN_ROLE_DESCRIPTIONS: Record<UserRole, string> = {
  org_admin:
    'Full administrative access across the organization: budgets, people, models, guardrails, sign-in settings, and audit logs.',
  bu_admin:
    'Manages teams, people, caps, and budget requests within their business unit; read-only access to models and settings.',
  team_manager:
    'Views team spend, edits member caps (except their own), approves team budget requests, and manages devices and keys.',
  finops_viewer:
    'Read-only access to organization spend, savings, adoption, chargeback, and system health.',
  security_auditor:
    'Read-only access to security findings, audit logs, roles, and system health; cannot change budgets or access.',
  developer:
    'Views personal usage, sets up workstation connections, and requests budget top-ups.',
};

/** Role, sign-in, status, secondary team access, password, and 2FA controls of a person. */
export function EntityPerson({
  form,
  state,
}: {
  form: EntityForm;
  state: Extract<EntityDrawerState, { kind: 'user' | 'edit-user' }>;
}) {
  const {
    buId,
    teamId,
    role,
    setRole,
    status,
    setStatus,
    idpProvider,
    setIdpProvider,
    initialPassword,
    setInitialPassword,
    initialMustChangePassword,
    setInitialMustChangePassword,
    resetPanelOpen,
    setResetPanelOpen,
    resetPassword,
    setResetPassword,
    resetMustChangePassword,
    setResetMustChangePassword,
    savingPassword,
    resetPasswordError,
    setResetPasswordError,
    userHasLocalPassword,
    canAssignOrgAdmin,
    isRoleDirectoryManaged,
    canResetLocalPassword,
    localAuthEnabled,
    canResetUserMfa,
    resetMfaConfirmOpen,
    setResetMfaConfirmOpen,
    resettingMfa,
    resetMfaError,
    setResetMfaError,
    handleSaveResetPassword,
    handleConfirmResetMfa,
    secondaryMemberships,
    pendingSecondaryTeamId,
    setPendingSecondaryTeamId,
    allActiveTeamsGrouped,
    membershipBusy,
    membershipError,
    canManageSecondaryMemberships,
    handleAddSecondaryTeam,
    handleRemoveSecondaryTeam,
  } = form;

  const isSwitchingToOffboarded =
    state.kind === 'edit-user' && status === 'offboarded' && state.user.userStatus !== 'offboarded';
  const visibleSecondaryMemberships = secondaryMemberships.filter((m) => m.teamId !== teamId);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor="entity-role" className="text-caption font-medium text-mid">
              Role
            </label>
            {isRoleDirectoryManaged ? (
              <span className="text-caption text-muted">Synced</span>
            ) : null}
          </div>
          <select
            id="entity-role"
            data-testid="entity-role-select"
            value={role}
            onChange={(e) => setRole(e.target.value as UserRole)}
            className="ledger-input"
          >
            <option value="developer">Developer</option>
            <option value="team_manager">Team manager</option>
            <option value="bu_admin">Business unit admin</option>
            {canAssignOrgAdmin ? (
              <>
                <option value="org_admin">Organization admin</option>
                <option value="finops_viewer">FinOps viewer</option>
                <option value="security_auditor">Security auditor</option>
              </>
            ) : null}
          </select>
        </div>

        {state.kind === 'user' ? (
          <div>
            <label htmlFor="entity-idp" className="ledger-label">
              Sign-in method
            </label>
            <select
              id="entity-idp"
              data-testid="entity-idp-select"
              value={idpProvider}
              onChange={(e) => setIdpProvider(e.target.value as IdpProvider)}
              className="ledger-input"
            >
              {localAuthEnabled ? <option value="standalone_local">Local account</option> : null}
              <option value="gcp_cloud_identity">Google Cloud Identity</option>
              <option value="entra_id">Microsoft Entra ID</option>
              <option value="generic_oidc">Custom OIDC</option>
              <option value="saml_sso">SAML 2.0</option>
            </select>
          </div>
        ) : (
          <div>
            <label htmlFor="entity-status" className="ledger-label">
              Account status
            </label>
            <select
              id="entity-status"
              data-testid="entity-status-select"
              value={status}
              onChange={(e) => setStatus(e.target.value as UserStatus)}
              className="ledger-input"
            >
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="offboarded">Offboarded</option>
            </select>
          </div>
        )}
      </div>

      <p data-testid="entity-role-description" className="text-small text-mid">
        {PLAIN_ROLE_DESCRIPTIONS[role]}
      </p>

      {!localAuthEnabled ? (
        <p
          data-testid="entity-local-auth-disabled-notice"
          className="rounded-xl border border-line bg-paper px-3.5 py-2.5 text-small text-mid"
        >
          Local password sign-in is disabled. Users sign in through corporate SSO.
        </p>
      ) : null}

      {state.kind === 'edit-user' && status === 'suspended' ? (
        <p className="rounded-xl border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-2.5 text-small text-ink">
          Suspending pauses access immediately and revokes active sessions. Access can be restored
          later.
        </p>
      ) : null}

      {state.kind === 'edit-user' && status === 'offboarded' ? (
        <div
          role="alert"
          data-testid="entity-offboard-warning-banner"
          className="flex items-start gap-2.5 rounded-xl border border-status-blocked-border bg-status-blocked-bg px-3.5 py-3 text-small text-status-blocked"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">
              {isSwitchingToOffboarded
                ? 'Saving as Offboarded immediately revokes all connected devices, virtual keys, and admin API tokens.'
                : 'This account is offboarded. All devices, keys, and admin API tokens are revoked.'}
            </p>
            <p className="text-caption text-mid">
              Pending budget top-up requests are also canceled. Historical spend and audit records
              remain intact.
            </p>
          </div>
        </div>
      ) : null}

      {state.kind === 'edit-user' ? (
        <div
          data-testid="entity-secondary-teams-section"
          className="space-y-3 border-t border-line pt-4"
        >
          <div>
            <p className="text-small font-semibold text-ink">
              Additional teams (secondary access)
            </p>
            <p className="mt-0.5 text-caption text-muted">
              Secondary memberships grant pilot model access and team visibility without doubling
              personal daily caps.
            </p>
          </div>

          {membershipError ? (
            <p
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
            >
              {membershipError}
            </p>
          ) : null}

          {visibleSecondaryMemberships.length > 0 ? (
            <div className="flex flex-wrap gap-2" data-testid="entity-secondary-team-chips">
              {visibleSecondaryMemberships.map((m) => {
                const showBu = Boolean(m.buName) && m.buId !== buId;
                return (
                  <span
                    key={m.teamId}
                    data-testid={`secondary-team-chip-${m.teamId}`}
                    className="inline-flex items-center gap-1.5 rounded-full border border-line bg-paper px-2.5 py-1 text-caption font-medium text-ink"
                  >
                    <span className="max-w-[220px] truncate">
                      {m.teamName ?? m.teamId}
                      {showBu ? ` (${m.buName})` : ''}
                    </span>
                    {m.source === 'idp_group' ? (
                      <span className="rounded bg-well px-1.5 py-0.5 text-caption text-muted">
                        Synced
                      </span>
                    ) : null}
                    {canManageSecondaryMemberships ? (
                      <button
                        type="button"
                        data-testid={`remove-secondary-team-${m.teamId}`}
                        disabled={membershipBusy}
                        onClick={() => void handleRemoveSecondaryTeam(m.teamId)}
                        aria-label={`Remove ${m.teamName ?? m.teamId}`}
                        className="rounded-full p-0.5 text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
                      >
                        <X className="size-3" strokeWidth={2} aria-hidden="true" />
                      </button>
                    ) : null}
                  </span>
                );
              })}
            </div>
          ) : (
            <p className="text-caption text-muted">
              No secondary teams assigned. Only their primary home team applies.
            </p>
          )}

          {canManageSecondaryMemberships ? (
            <div className="flex flex-wrap items-center gap-2">
              <SearchableSelect
                ariaLabel="Add secondary team"
                testId="add-secondary-team-select"
                value={pendingSecondaryTeamId}
                onChange={setPendingSecondaryTeamId}
                disabled={membershipBusy || allActiveTeamsGrouped.length === 0}
                placeholder={
                  allActiveTeamsGrouped.length > 0
                    ? 'Select a team to add...'
                    : 'No other active teams available'
                }
                searchPlaceholder="Search teams or business units..."
                options={allActiveTeamsGrouped.flatMap((group) =>
                  group.teams.map((tm) => ({
                    value: tm.teamId,
                    label: tm.name,
                    hint: group.buName,
                    searchText: `${group.buName} ${tm.teamId}`,
                  })),
                )}
                className="min-w-[200px] flex-1"
              />
              <button
                type="button"
                data-testid="btn-add-secondary-team"
                disabled={membershipBusy || !pendingSecondaryTeamId}
                onClick={() => void handleAddSecondaryTeam()}
                className="ledger-btn-secondary shrink-0"
              >
                <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
                {membershipBusy ? 'Adding…' : 'Add secondary team'}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {localAuthEnabled && state.kind === 'user' && isLocalIdpProvider(idpProvider) ? (
        <div
          data-testid="entity-initial-password-section"
          className="space-y-3 border-t border-line pt-4"
        >
          <PasswordField
            name="initial-password"
            label="Initial password (optional)"
            placeholder="At least 10 characters"
            minLength={initialPassword ? 10 : undefined}
            value={initialPassword}
            onChange={setInitialPassword}
          />
          <label className="flex cursor-pointer items-start gap-2.5 text-small text-ink">
            <input
              id="entity-initial-must-change-password"
              data-testid="entity-initial-must-change-password"
              type="checkbox"
              checked={initialMustChangePassword}
              onChange={(e) => setInitialMustChangePassword(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-plot"
            />
            <span>Require password change on next sign-in</span>
          </label>
          <p className="ledger-hint">Allows this user to sign in immediately with email and password.</p>
        </div>
      ) : null}

      {canResetLocalPassword ? (
        <div
          data-testid="entity-reset-password-section"
          className="space-y-3 border-t border-line pt-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-small font-medium text-ink">Local password</p>
              <p className="text-caption text-muted">
                {userHasLocalPassword ? 'Password is set' : 'No password set yet'}
              </p>
            </div>
            <button
              type="button"
              id="btn-toggle-reset-password"
              data-testid="btn-toggle-reset-password"
              onClick={() => {
                setResetPanelOpen((v) => !v);
                setResetPasswordError(null);
              }}
              className="ledger-btn-secondary"
            >
              {resetPanelOpen ? 'Cancel reset' : 'Reset password'}
            </button>
          </div>

          {resetPanelOpen ? (
            <div className="space-y-2.5 pt-1">
              {resetPasswordError ? (
                <p
                  role="alert"
                  className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-2.5 py-2 text-small text-status-blocked"
                >
                  {resetPasswordError}
                </p>
              ) : null}

              <PasswordField
                name="reset-password"
                label="New password (at least 10 characters)"
                placeholder="Enter or generate a password"
                value={resetPassword}
                onChange={(next) => {
                  setResetPassword(next);
                  setResetPasswordError(null);
                }}
              />

              <label className="flex cursor-pointer items-start gap-2.5 text-small text-ink">
                <input
                  id="entity-reset-must-change-password"
                  data-testid="entity-reset-must-change-password"
                  type="checkbox"
                  checked={resetMustChangePassword}
                  onChange={(e) => setResetMustChangePassword(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span>Require password change on next sign-in</span>
              </label>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  id="btn-save-reset-password"
                  data-testid="btn-save-reset-password"
                  disabled={savingPassword || resetPassword.trim().length < 10}
                  onClick={() => void handleSaveResetPassword()}
                  className="ledger-btn-secondary"
                >
                  {savingPassword ? 'Saving…' : 'Save new password'}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {canResetUserMfa && state.kind === 'edit-user' ? (
        <div data-testid="entity-mfa-section" className="space-y-2 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-small font-medium text-ink">Two-step verification (2FA)</p>
              <p className="text-caption text-muted">Active on this account</p>
            </div>
            <button
              type="button"
              id="btn-reset-user-mfa"
              data-testid="btn-reset-user-mfa"
              onClick={() => {
                setResetMfaError(null);
                setResetMfaConfirmOpen(true);
              }}
              className="ledger-btn-secondary"
            >
              <ShieldOff className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Reset 2FA
            </button>
          </div>
        </div>
      ) : null}

      {resetMfaConfirmOpen && state.kind === 'edit-user' ? (
        <Dialog
          title={`Reset 2FA for ${state.user.displayName}?`}
          icon={ShieldOff}
          tone="warn"
          busy={resettingMfa}
          onClose={() => setResetMfaConfirmOpen(false)}
          testId="reset-user-mfa-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={resettingMfa}
                onClick={() => setResetMfaConfirmOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-confirm-reset-user-mfa"
                disabled={resettingMfa}
                onClick={() => void handleConfirmResetMfa()}
                className="ledger-btn-danger"
              >
                {resettingMfa ? 'Resetting…' : 'Reset 2FA'}
              </button>
            </>
          }
        >
          <div className="space-y-3">
            {resetMfaError ? (
              <p
                role="alert"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-2.5 py-2 text-small text-status-blocked"
              >
                {resetMfaError}
              </p>
            ) : null}
            <p className="text-body text-mid">
              This removes the authenticator app secret and all unused backup recovery codes for{' '}
              <strong className="font-semibold text-ink">{state.user.email}</strong>. This action
              is recorded in the admin audit log.
            </p>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
