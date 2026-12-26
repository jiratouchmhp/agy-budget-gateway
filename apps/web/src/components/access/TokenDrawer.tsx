import { useEffect, useMemo, useState } from 'react';
import type { UserRole } from '@agy/shared';
import { createAdminApiToken } from '../../api/client';
import { useSession } from '../../session';
import { formatRoleLabel } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';

const ORG_ADMIN_TOKEN_ROLES: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

const BU_ADMIN_TOKEN_ROLES: UserRole[] = ['bu_admin', 'team_manager', 'developer'];

/** A token right after it was made. The server never shows it again. */
export interface NewToken {
  name: string;
  rawToken: string;
}

/** The form behind "Create API token". */
export function TokenDrawer({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (token: NewToken) => void }) {
  const { role: sessionRole, tree } = useSession();
  const { pushToast } = useToast();
  const isBuAdmin = sessionRole === 'bu_admin';
  const availableRoles = isBuAdmin ? BU_ADMIN_TOKEN_ROLES : ORG_ADMIN_TOKEN_ROLES;
  const [name, setName] = useState('');
  const [tokenRole, setTokenRole] = useState<UserRole>(isBuAdmin ? 'bu_admin' : 'finops_viewer');
  const [buId, setBuId] = useState('');
  const [scopesRaw, setScopesRaw] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );

  useEffect(() => {
    if (!open) return;
    setName('');
    setTokenRole(isBuAdmin ? 'bu_admin' : 'finops_viewer');
    setBuId('');
    setScopesRaw('');
    setExpiresInDays('90');
    setFormError(null);
  }, [open, isBuAdmin]);

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Token name must be at least 2 characters.');
      return;
    }
    const scopes = scopesRaw
      .split(/[,\n\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedDays = expiresInDays === 'never' ? null : Number(expiresInDays);

    setCreating(true);
    try {
      const res = await createAdminApiToken({
        name: trimmedName,
        role: tokenRole,
        buId: buId || null,
        scopes,
        expiresInDays: parsedDays && parsedDays > 0 ? parsedDays : null,
      });
      onClose();
      pushToast({
        variant: 'success',
        title: `Created API token "${trimmedName}"`,
        description: 'Copy it now. You cannot see it again.',
      });
      onCreated({ name: trimmedName, rawToken: res.rawToken });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create API token.');
    } finally {
      setCreating(false);
    }
  }

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !creating && onClose()}
      title="Create API token"
      subtitle="For automation and scheduled exports. The token is displayed only once."
      testId="create-admin-token-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={creating}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="create-admin-token-form"
            data-testid="btn-submit-admin-token"
            disabled={creating}
            className="ledger-btn-primary"
          >
            {creating ? 'Creating…' : 'Create API token'}
          </button>
        </>
      }
    >
      <form id="create-admin-token-form" onSubmit={handleCreateSubmit} className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {formError}
          </div>
        ) : null}

        <div>
          <label htmlFor="pat-name" className="ledger-label">
            Token name
          </label>
          <input
            id="pat-name"
            data-testid="pat-name"
            type="text"
            required
            minLength={2}
            maxLength={120}
            placeholder="e.g. terraform-finops-exporter"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="pat-role" className="ledger-label">
              Role
            </label>
            <select
              id="pat-role"
              data-testid="pat-role"
              value={tokenRole}
              onChange={(e) => setTokenRole(e.target.value as UserRole)}
              className="ledger-input"
            >
              {availableRoles.map((r) => (
                <option key={r} value={r}>
                  {formatRoleLabel(r)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="pat-expires" className="ledger-label">
              Expiration
            </label>
            <select
              id="pat-expires"
              data-testid="pat-expires"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              className="ledger-input"
            >
              <option value="30">30 days</option>
              <option value="90">90 days (recommended)</option>
              <option value="180">180 days</option>
              <option value="365">365 days</option>
              <option value="never">No expiration</option>
            </select>
          </div>
        </div>

        {!isBuAdmin && buOptions.length > 0 ? (
          <div>
            <label htmlFor="pat-bu" className="ledger-label">
              Business unit scope (optional)
            </label>
            <select
              id="pat-bu"
              value={buId}
              onChange={(e) => setBuId(e.target.value)}
              className="ledger-input"
            >
              <option value="">Organization (all business units)</option>
              {buOptions.map((b) => (
                <option key={b.buId} value={b.buId}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div>
          <label htmlFor="pat-scopes" className="ledger-label">
            Scopes (optional, comma-separated)
          </label>
          <input
            id="pat-scopes"
            data-testid="pat-scopes"
            type="text"
            placeholder="e.g. finops:read, budgets:write, users:read"
            value={scopesRaw}
            onChange={(e) => setScopesRaw(e.target.value)}
            className="ledger-input font-code"
          />
          <p className="ledger-hint">
            Leave blank to inherit all permissions from the assigned role.
          </p>
        </div>
      </form>
    </SlideOverDrawer>
  );
}
