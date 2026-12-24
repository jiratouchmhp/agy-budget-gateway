import type { IdpProvider, UserRole, UserStatus } from '@agy/shared';
import { PasswordField } from './PasswordField';
import { isLocalIdpProvider, type EntityDrawerState, type EntityForm } from './useEntityForm';

const PLAIN_ROLE_DESCRIPTIONS: Record<UserRole, string> = {
  org_admin:
    'Manages the whole organization: budgets, people, models, guardrails, sign-in settings, and audit logs.',
  bu_admin:
    'Manages teams, people, caps, and budget requests inside their own business unit; read-only access to models and settings.',
  team_manager:
    'Sees their team’s spend, edits member caps (except their own), approves team budget requests, and manages devices and keys.',
  finops_viewer:
    'Read-only access to organization spend, savings, adoption, chargeback, and system health.',
  security_auditor:
    'Read-only access to security findings, audit logs, roles, and system health; cannot change budgets or access.',
  developer:
    'Views their own usage, sets up their editor connection, and asks for extra budget.',
};

/** Role, sign-in, status and password of a person. */
export function EntityPerson({ form, state }: { form: EntityForm; state: Extract<EntityDrawerState, { kind: 'user' | 'edit-user' }> }) {
  const { role, setRole, status, setStatus, idpProvider, setIdpProvider, initialPassword, setInitialPassword, resetPanelOpen, setResetPanelOpen, resetPassword, setResetPassword, savingPassword, resetPasswordError, setResetPasswordError, userHasLocalPassword, canAssignOrgAdmin, isRoleDirectoryManaged, canResetLocalPassword, handleSaveResetPassword } = form;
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
            <option value="bu_admin">Unit admin</option>
            {canAssignOrgAdmin ? (
              <option value="org_admin">Organization admin</option>
            ) : null}
            <option value="finops_viewer">FinOps viewer</option>
            <option value="security_auditor">Security auditor</option>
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
              <option value="standalone_local">Local account</option>
              <option value="gcp_cloud_identity">Google Cloud Identity</option>
              <option value="entra_id">Microsoft Entra ID</option>
              <option value="generic_oidc">Company sign-in (OIDC)</option>
            </select>
          </div>
        ) : (
          <div>
            <label htmlFor="entity-status" className="ledger-label">
              Account status
            </label>
            <select
              id="entity-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as UserStatus)}
              className="ledger-input"
            >
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="offboarded">Left the company</option>
            </select>
          </div>
        )}
      </div>

      <p data-testid="entity-role-description" className="text-small text-mid">
        {PLAIN_ROLE_DESCRIPTIONS[role]}
      </p>

      {state.kind === 'edit-user' && status !== 'active' ? (
        <p className="text-small text-status-alert">
          {status === 'suspended'
            ? 'Suspending pauses access right away. You can restore access later.'
            : 'Marking someone as left the company stops their access and keeps their past spend for reporting.'}
        </p>
      ) : null}

      {state.kind === 'user' && isLocalIdpProvider(idpProvider) ? (
        <div data-testid="entity-initial-password-section" className="space-y-2 border-t border-line pt-4">
          <PasswordField
            name="initial-password"
            label="Initial password (optional)"
            placeholder="At least 10 characters"
            minLength={initialPassword ? 10 : undefined}
            value={initialPassword}
            onChange={setInitialPassword}
          />
          <p className="ledger-hint">Lets this person sign in right away with email and password.</p>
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
    </div>
  );
}
