import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AdminApiToken, AdminApiTokenStatus, UserRole } from '@agy/shared';
import { Check, Copy, RefreshCw, Search, X } from 'lucide-react';
import {
  createAdminApiToken,
  listAdminApiTokens,
  revokeAdminApiToken,
} from '../../api/client';
import { useRoute } from '../../router';
import { useSession } from '../../session';
import { formatDateTime, formatRoleLabel } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { EmptyNote, LoadError, Skeleton } from '../ui/Page';

const ORG_ADMIN_TOKEN_ROLES: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

const BU_ADMIN_TOKEN_ROLES: UserRole[] = ['bu_admin', 'team_manager', 'developer'];

type TokenStatusFilter = 'all' | AdminApiTokenStatus;

function parseStatus(raw: string | undefined): TokenStatusFilter {
  if (raw === 'revoked' || raw === 'all') return raw;
  return 'active';
}

export interface AccessTokensViewProps {
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
}

export function AccessTokensView({
  createOpen,
  onOpenCreate,
  onCloseCreate,
}: AccessTokensViewProps) {
  const { route, setParams } = useRoute();
  const { role: sessionRole, capabilities, tree } = useSession();
  const { pushToast } = useToast();

  const isBuAdmin = sessionRole === 'bu_admin';
  const canManage = !sessionRole || sessionRole === 'org_admin' || isBuAdmin;
  const availableRoles = isBuAdmin ? BU_ADMIN_TOKEN_ROLES : ORG_ADMIN_TOKEN_ROLES;

  const urlQ = route.params.q ?? '';
  const statusFilter = parseStatus(route.params.status);

  const [searchInput, setSearchInput] = useState(urlQ);
  const debounceRef = useRef<number | null>(null);
  const [tokens, setTokens] = useState<AdminApiToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [tokenToRevoke, setTokenToRevoke] = useState<AdminApiToken | null>(null);
  const [revoking, setRevoking] = useState(false);

  // One-time reveal
  const [revealedToken, setRevealedToken] = useState<{
    name: string;
    rawToken: string;
  } | null>(null);
  const [copiedRawToken, setCopiedRawToken] = useState(false);

  // Create form state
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
  const buNameById = useMemo(
    () => new Map(buOptions.map((b) => [b.buId, b.name])),
    [buOptions],
  );

  useEffect(() => {
    setSearchInput(urlQ);
  }, [urlQ]);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    };
  }, []);

  useEffect(() => {
    if (!createOpen) return;
    setName('');
    setTokenRole(isBuAdmin ? 'bu_admin' : 'finops_viewer');
    setBuId('');
    setScopesRaw('');
    setExpiresInDays('90');
    setFormError(null);
  }, [createOpen, isBuAdmin]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    listAdminApiTokens({ status: statusFilter })
      .then((list) => {
        if (active) setTokens(list);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load API tokens.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [statusFilter, reloadTick]);

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchInput(next);
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      debounceRef.current = window.setTimeout(() => {
        setParams({ q: next.trim() || undefined }, { replace: true });
      }, 180);
    },
    [setParams],
  );

  const filteredTokens = useMemo(() => {
    const q = urlQ.trim().toLowerCase();
    if (!q) return tokens;
    return tokens.filter((t) =>
      [t.name, t.tokenPrefix, t.role, t.buId ?? '', buNameById.get(t.buId ?? '') ?? '', ...t.scopes]
        .join(' ')
        .toLowerCase()
        .includes(q),
    );
  }, [tokens, urlQ, buNameById]);

  async function handleCopyRawToken(raw: string) {
    try {
      await navigator.clipboard.writeText(raw);
      setCopiedRawToken(true);
      window.setTimeout(() => setCopiedRawToken(false), 1800);
    } catch {
      pushToast({ variant: 'warning', title: 'Select and copy the token manually' });
    }
  }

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
      onCloseCreate();
      setRevealedToken({ name: trimmedName, rawToken: res.rawToken });
      setCopiedRawToken(false);
      pushToast({
        variant: 'success',
        title: `Created API token "${trimmedName}"`,
        description: 'Copy the token now — it will not be shown again.',
      });
      setReloadTick((t) => t + 1);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create API token.');
    } finally {
      setCreating(false);
    }
  }

  async function handleConfirmRevoke() {
    if (!tokenToRevoke) return;
    const tk = tokenToRevoke;
    setRevoking(true);
    try {
      await revokeAdminApiToken(tk.tokenId);
      setTokenToRevoke(null);
      pushToast({
        variant: 'success',
        title: `Revoked token "${tk.name}"`,
        description: `Requests using ${tk.tokenPrefix}… are rejected immediately.`,
      });
      setReloadTick((t) => t + 1);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke token',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRevoking(false);
    }
  }

  return (
    <div className="space-y-5" data-testid="admin-api-tokens-panel">
      <p className="max-w-[72ch] text-body text-mid">
        Scoped bearer tokens for scripts, Terraform, and scheduled exports calling the admin API.
      </p>

      {/* Honest IAP notice when Google sign-in protects the deployment */}
      {capabilities.iapProtected ? (
        <div
          data-testid="admin-tokens-iap-notice"
          className="rounded-xl border border-line bg-paper px-4 py-3 text-body text-mid"
        >
          <strong className="font-semibold text-ink">
            A token alone is not enough on this site.
          </strong>{' '}
          Google sign-in protects this deployment, so any script using a token must also pass
          Google sign-in. Otherwise requests are blocked before the token is checked.
        </div>
      ) : null}

      {/* One-time revealed secret */}
      {revealedToken ? (
        <div
          role="status"
          data-testid="admin-token-one-time-reveal"
          className="space-y-2.5 rounded-xl border border-status-healthy-border bg-positive-soft/60 px-4 py-3.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-body font-semibold text-positive">
                Copy the token for “{revealedToken.name}” now
              </p>
              <p className="text-small text-mid">
                Only a hash is stored on the server, so this value cannot be shown again once you
                close this notice. Send it in the{' '}
                <code>Authorization: Bearer &lt;token&gt;</code> header.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                data-testid="btn-copy-admin-token"
                onClick={() => void handleCopyRawToken(revealedToken.rawToken)}
                className="ledger-btn-secondary h-9"
              >
                {copiedRawToken ? (
                  <Check className="size-3.5 text-positive" aria-hidden="true" />
                ) : (
                  <Copy className="size-3.5" aria-hidden="true" />
                )}
                {copiedRawToken ? 'Copied' : 'Copy token'}
              </button>
              <button
                type="button"
                aria-label="Dismiss one-time API token"
                onClick={() => setRevealedToken(null)}
                className="grid size-9 place-items-center rounded-lg border border-line bg-card text-mid hover:bg-well hover:text-ink"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <code
            data-testid="admin-token-raw-value"
            className="block overflow-x-auto rounded-lg border border-status-healthy-border/70 bg-card px-3 py-2 text-small text-ink select-all"
          >
            {revealedToken.rawToken}
          </code>
        </div>
      ) : null}

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              id="admin-tokens-search-input"
              data-testid="admin-tokens-search-input"
              aria-label="Search API tokens by name, prefix, role, or scope"
              type="text"
              placeholder="Search name, prefix, role…"
              value={searchInput}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="preline-search-soft h-10 sm:h-9 pr-8 pl-8 text-small"
            />
            {searchInput ? (
              <button
                type="button"
                aria-label="Clear token search"
                onClick={() => handleSearchChange('')}
                className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            id="admin-tokens-status-filter"
            aria-label="Filter API tokens by status"
            value={statusFilter}
            onChange={(e) =>
              setParams(
                { status: e.target.value === 'active' ? undefined : e.target.value },
                { replace: true },
              )
            }
            className="h-10 sm:h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <option value="active">Active tokens</option>
            <option value="revoked">Revoked</option>
            <option value="all">All statuses</option>
          </select>
        </div>

        <button
          type="button"
          onClick={() => setReloadTick((t) => t + 1)}
          disabled={loading}
          className="ledger-btn-secondary h-10 sm:h-9"
        >
          <RefreshCw
            className={`size-3.5 ${loading ? 'animate-spin' : ''}`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {/* Table */}
      {error ? (
        <LoadError
          what="API tokens"
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
        />
      ) : loading && tokens.length === 0 ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-44 w-full" />
        </div>
      ) : filteredTokens.length === 0 ? (
        <EmptyNote
          title={urlQ.trim() ? 'No API tokens match your search' : 'No API tokens created yet'}
          body="Create a scoped token for automated exports, Terraform, or internal tools."
          action={
            urlQ.trim() ? (
              <button
                type="button"
                onClick={() => handleSearchChange('')}
                className="ledger-btn-secondary"
              >
                Clear search
              </button>
            ) : canManage ? (
              <button type="button" onClick={onOpenCreate} className="ledger-btn-secondary">
                Create API token
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-body">
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Token</th>
                  <th scope="col" className="ledger-th">Role and unit</th>
                  <th scope="col" className="ledger-th">Scopes</th>
                  <th scope="col" className="ledger-th">Expires</th>
                  <th scope="col" className="ledger-th">Last used</th>
                  <th scope="col" className="ledger-th text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredTokens.map((tk) => (
                  <tr
                    key={tk.tokenId}
                    data-testid={`admin-token-row-${tk.tokenId}`}
                    className="transition-colors hover:bg-surface-hover"
                  >
                    <td className="max-w-[220px] px-3.5 py-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">{tk.name}</span>
                        {tk.status === 'revoked' ? (
                          <StatusTag label="Revoked" tone="blocked" />
                        ) : null}
                      </div>
                      <p className="font-code text-caption text-muted">{tk.tokenPrefix}…</p>
                    </td>
                    <td className="px-3.5 py-3 text-small whitespace-nowrap">
                      <p className="font-medium text-ink">{formatRoleLabel(tk.role)}</p>
                      <p className="text-muted">
                        {tk.buId ? (buNameById.get(tk.buId) ?? tk.buId) : 'Whole organization'}
                      </p>
                    </td>
                    <td className="max-w-[200px] px-3.5 py-3 text-small text-mid">
                      {tk.scopes.length > 0 ? (
                        <span
                          className="block truncate font-code text-caption"
                          title={tk.scopes.join(', ')}
                        >
                          {tk.scopes.slice(0, 3).join(', ')}
                          {tk.scopes.length > 3 ? ` +${tk.scopes.length - 3}` : ''}
                        </span>
                      ) : (
                        <span className="text-muted">All role endpoints</span>
                      )}
                    </td>
                    <td className="px-3.5 py-3 font-mono-tabular text-small text-ink whitespace-nowrap">
                      {tk.expiresAt ? formatDateTime(tk.expiresAt) : 'No expiration'}
                    </td>
                    <td className="px-3.5 py-3 font-mono-tabular text-small text-mid whitespace-nowrap">
                      {tk.lastUsedAt ? formatDateTime(tk.lastUsedAt) : 'Not used yet'}
                    </td>
                    <td className="px-3.5 py-3 text-right whitespace-nowrap">
                      {canManage && tk.status === 'active' ? (
                        <button
                          type="button"
                          data-testid={`revoke-admin-token-${tk.tokenId}`}
                          onClick={() => setTokenToRevoke(tk)}
                          className="ledger-btn-secondary h-9 sm:h-8 px-2.5 text-small text-status-blocked"
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="text-small text-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create API Token Drawer */}
      <SlideOverDrawer
        open={createOpen}
        onClose={() => !creating && onCloseCreate()}
        title="Create API token"
        subtitle="The token is shown once after creation and verified by hash on every API call."
        testId="create-admin-token-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={onCloseCreate}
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
                <option value="">Whole organization</option>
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
              Scope tags (optional, comma-separated)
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
              Leave blank to allow all endpoints permitted by the selected role.
            </p>
          </div>
        </form>
      </SlideOverDrawer>

      {/* Revoke confirmation dialog */}
      {tokenToRevoke ? (
        <Dialog
          title={`Revoke "${tokenToRevoke.name}"?`}
          busy={revoking}
          onClose={() => setTokenToRevoke(null)}
          testId="revoke-admin-token-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={revoking}
                onClick={() => setTokenToRevoke(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-admin-token-${tokenToRevoke.tokenId}`}
                disabled={revoking}
                onClick={() => void handleConfirmRevoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke token'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Any script or integration sending{' '}
            <span className="font-code text-ink">{tokenToRevoke.tokenPrefix}…</span> will lose
            access immediately.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
