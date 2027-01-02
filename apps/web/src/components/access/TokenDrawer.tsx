import { useEffect, useMemo, useState } from 'react';
import type { UserRole } from '@agy/shared';
import { createAdminApiToken } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatRoleLabel } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';
import { SearchableSelect } from '../ui/SearchableSelect';
import { useTeamOptions } from './WorkloadDrawer';

const ORG_ADMIN_TOKEN_ROLES: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

const BU_ADMIN_TOKEN_ROLES: UserRole[] = ['bu_admin', 'team_manager', 'developer'];

export const PAT_SCOPE_DOMAINS = [
  { id: 'budgets', label: 'Budgets', detail: 'Pools, caps, top-ups, simulator' },
  { id: 'models', label: 'Models', detail: 'Catalog, routing, pricing' },
  { id: 'analytics', label: 'Analytics', detail: 'Usage and spend charts' },
  { id: 'finops', label: 'FinOps', detail: 'Chargeback, savings, digests' },
  { id: 'logs', label: 'Audit logs', detail: 'Security findings and inbox' },
  { id: 'identity', label: 'Identity', detail: 'Sign-in, workloads, reviews' },
  { id: 'users', label: 'People', detail: 'Accounts, devices, keys' },
  { id: 'hierarchy', label: 'Organization', detail: 'Business units and teams' },
  { id: 'ops', label: 'Settings & health', detail: 'System settings and status' },
] as const;

export type PatScopeDomainId = (typeof PAT_SCOPE_DOMAINS)[number]['id'];

/** A token right after it was made. The server never shows it again. */
export interface NewToken {
  name: string;
  rawToken: string;
}

/** The form behind "Create API token". */
export function TokenDrawer({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (token: NewToken) => void;
}) {
  const { role: sessionRole, buId: sessionBuId, tree } = useSession();
  const { pushToast } = useToast();
  const isBuAdmin = sessionRole === 'bu_admin';
  const availableRoles = isBuAdmin ? BU_ADMIN_TOKEN_ROLES : ORG_ADMIN_TOKEN_ROLES;
  const allTeams = useTeamOptions();

  const [name, setName] = useState('');
  const [tokenRole, setTokenRole] = useState<UserRole>(isBuAdmin ? 'bu_admin' : 'finops_viewer');
  const [buId, setBuId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [limitScopes, setLimitScopes] = useState(false);
  const [selectedScopes, setSelectedScopes] = useState<Set<string>>(() => new Set());
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );

  const scopedTeams = useMemo(
    () =>
      allTeams.filter((t) => {
        if (isBuAdmin && sessionBuId) return t.buId === sessionBuId;
        if (buId) return t.buId === buId;
        return true;
      }),
    [allTeams, isBuAdmin, sessionBuId, buId],
  );

  const needsBu = tokenRole === 'bu_admin';
  const needsTeam = tokenRole === 'team_manager' || tokenRole === 'developer';

  useEffect(() => {
    if (!open) return;
    const defaultRole: UserRole = isBuAdmin ? 'bu_admin' : 'finops_viewer';
    setName('');
    setTokenRole(defaultRole);
    setBuId(isBuAdmin ? (sessionBuId ?? '') : '');
    setTeamId('');
    setLimitScopes(false);
    setSelectedScopes(new Set());
    setExpiresInDays('90');
    setFormError(null);
  }, [open, isBuAdmin, sessionBuId]);

  useEffect(() => {
    if (!open) return;
    if (needsBu && !isBuAdmin && !buId && buOptions[0]) {
      setBuId(buOptions[0].buId);
    }
    if (needsTeam) {
      const valid = scopedTeams.some((t) => t.teamId === teamId);
      if (!valid) {
        setTeamId(scopedTeams[0]?.teamId ?? '');
      }
    } else if (teamId) {
      setTeamId('');
    }
  }, [open, needsBu, needsTeam, isBuAdmin, buId, buOptions, scopedTeams, teamId]);

  function toggleScope(scope: string) {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      return next;
    });
  }

  const orderedScopes = useMemo(() => {
    const out: string[] = [];
    for (const domain of PAT_SCOPE_DOMAINS) {
      const r = `${domain.id}:read`;
      const w = `${domain.id}:write`;
      if (selectedScopes.has(r)) out.push(r);
      if (selectedScopes.has(w)) out.push(w);
    }
    return out;
  }, [selectedScopes]);

  const teamSelectOptions = useMemo(
    () =>
      scopedTeams.map((tm) => ({
        value: tm.teamId,
        label: `${tm.buName} / ${tm.teamName}`,
        searchText: `${tm.buName} ${tm.teamName} ${tm.teamId}`,
      })),
    [scopedTeams],
  );

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Token name must be at least 2 characters.');
      return;
    }

    let resolvedBuId: string | null = isBuAdmin ? (sessionBuId ?? null) : (buId || null);
    let resolvedTeamId: string | null = null;

    if (needsBu && !resolvedBuId) {
      setFormError('Select a business unit for a business unit admin token.');
      return;
    }

    if (needsTeam) {
      const matchedTeam = scopedTeams.find((t) => t.teamId === teamId);
      if (!matchedTeam) {
        setFormError(`Select a team for a ${formatRoleLabel(tokenRole).toLowerCase()} token.`);
        return;
      }
      resolvedTeamId = matchedTeam.teamId;
      resolvedBuId = matchedTeam.buId;
    }

    if (limitScopes && orderedScopes.length === 0) {
      setFormError('Select at least one domain permission, or switch to full role permissions.');
      return;
    }

    const parsedDays = expiresInDays === 'never' ? null : Number(expiresInDays);

    setCreating(true);
    try {
      const res = await createAdminApiToken({
        name: trimmedName,
        role: tokenRole,
        buId: resolvedBuId,
        teamId: resolvedTeamId,
        scopes: limitScopes ? orderedScopes : [],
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
              {needsBu ? 'Business unit scope (required)' : 'Business unit scope (optional)'}
            </label>
            <SearchableSelect
              id="pat-bu"
              testId="pat-bu"
              ariaLabel="Business unit scope"
              value={buId}
              onChange={setBuId}
              options={[
                ...(!needsBu
                  ? [{ value: '', label: 'Organization (all business units)' }]
                  : []),
                ...buOptions.map((b) => ({
                  value: b.buId,
                  label: b.name,
                  searchText: `${b.name} ${b.buId}`,
                })),
              ]}
              placeholder={needsBu ? 'Select a business unit…' : 'Organization (all business units)'}
              searchPlaceholder="Search business units…"
              emptyText="No active business units available."
            />
          </div>
        ) : null}

        {needsTeam ? (
          <div>
            <label htmlFor="pat-team" className="ledger-label">
              Team scope (required)
            </label>
            <SearchableSelect
              id="pat-team"
              testId="pat-team"
              ariaLabel="Team scope"
              value={teamId}
              onChange={setTeamId}
              options={teamSelectOptions}
              placeholder="Select team…"
              searchPlaceholder="Search teams…"
              emptyText="No active teams available in this scope."
            />
            <p className="ledger-hint">
              {formatRoleLabel(tokenRole)} tokens must be bound to an active team.
            </p>
          </div>
        ) : null}

        <div className="space-y-2.5 border-t border-line pt-4" data-testid="pat-scopes-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="ledger-label mb-0">Domain permissions</span>
            <div className="inline-flex rounded-lg border border-line bg-paper p-0.5 text-caption">
              <button
                type="button"
                data-testid="pat-scopes-mode-all"
                onClick={() => setLimitScopes(false)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  !limitScopes ? 'bg-card text-ink shadow-ledger' : 'text-mid hover:text-ink',
                )}
              >
                Full role permissions
              </button>
              <button
                type="button"
                data-testid="pat-scopes-mode-custom"
                onClick={() => setLimitScopes(true)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  limitScopes ? 'bg-card text-ink shadow-ledger' : 'text-mid hover:text-ink',
                )}
              >
                Limit domains ({orderedScopes.length})
              </button>
            </div>
          </div>

          {!limitScopes ? (
            <p className="text-caption text-mid">
              Inherits all API endpoints allowed for the selected role.
            </p>
          ) : (
            <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3">
              <div className="divide-y divide-line">
                {PAT_SCOPE_DOMAINS.map((domain) => {
                  const readScope = `${domain.id}:read`;
                  const writeScope = `${domain.id}:write`;
                  const hasRead = selectedScopes.has(readScope);
                  const hasWrite = selectedScopes.has(writeScope);
                  return (
                    <div
                      key={domain.id}
                      className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        <p className="text-small font-medium text-ink">{domain.label}</p>
                        <p className="truncate text-caption text-muted">{domain.detail}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-3 text-caption">
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink">
                          <input
                            type="checkbox"
                            data-testid={`pat-scope-${domain.id}-read`}
                            checked={hasRead}
                            onChange={() => toggleScope(readScope)}
                            className="size-4 accent-plot"
                          />
                          Read
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink">
                          <input
                            type="checkbox"
                            data-testid={`pat-scope-${domain.id}-write`}
                            checked={hasWrite}
                            onChange={() => toggleScope(writeScope)}
                            className="size-4 accent-plot"
                          />
                          Write
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>

              {orderedScopes.length > 0 ? (
                <div
                  data-testid="pat-selected-scopes"
                  className="flex flex-wrap items-center gap-1.5 border-t border-line pt-2"
                >
                  {orderedScopes.map((scope) => (
                    <Chip key={scope} tone="blue" className="font-code">
                      {scope}
                    </Chip>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </form>
    </SlideOverDrawer>
  );
}
