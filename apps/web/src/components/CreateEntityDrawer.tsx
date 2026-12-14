import { useEffect, useMemo, useState } from 'react';
import type { IdpProvider, OrgNode, UserNode, UserRole, UserStatus } from '@agy/shared';
import { Building2, UserPlus, Users } from 'lucide-react';
import { createBusinessUnit, createTeam, createUser, updateUser } from '../api/client';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';

export type EntityDrawerState =
  | { kind: 'bu'; defaultOrgId: string }
  | { kind: 'team'; defaultOrgId: string; defaultBuId?: string }
  | { kind: 'user'; defaultOrgId: string; defaultBuId?: string; defaultTeamId?: string }
  | { kind: 'edit-user'; user: UserNode }
  | null;

interface CreateEntityDrawerProps {
  state: EntityDrawerState;
  organizations: OrgNode[];
  onClose: () => void;
  onSaved: () => void;
}

export function CreateEntityDrawer({
  state,
  organizations,
  onClose,
  onSaved,
}: CreateEntityDrawerProps) {
  const { pushToast } = useToast();

  // Shared fields
  const [orgId, setOrgId] = useState('');
  const [buId, setBuId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [name, setName] = useState('');
  const [slugId, setSlugId] = useState('');
  const [costCenter, setCostCenter] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('developer');
  const [status, setStatus] = useState<UserStatus>('active');
  const [idpProvider, setIdpProvider] = useState<IdpProvider>('entra_id');
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('');
  const [dailyUsdLimit, setDailyUsdLimit] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedOrg = useMemo(
    () => organizations.find((o) => o.orgId === orgId) ?? organizations[0],
    [organizations, orgId],
  );
  const availableBUs = useMemo(() => selectedOrg?.businessUnits ?? [], [selectedOrg]);
  const selectedBU = useMemo(
    () => availableBUs.find((b) => b.buId === buId) ?? availableBUs[0],
    [availableBUs, buId],
  );
  const availableTeams = useMemo(() => selectedBU?.teams ?? [], [selectedBU]);

  useEffect(() => {
    if (!state) return;
    setError(null);
    setSlugId('');
    setCostCenter('');
    setDailyUsdLimit('');

    if (state.kind === 'bu') {
      setOrgId(state.defaultOrgId || organizations[0]?.orgId || '');
      setName('');
      setEmail('');
      setMonthlyUsdLimit('5000');
    } else if (state.kind === 'team') {
      const targetOrgId = state.defaultOrgId || organizations[0]?.orgId || '';
      const org = organizations.find((o) => o.orgId === targetOrgId) ?? organizations[0];
      setOrgId(org?.orgId ?? '');
      setBuId(state.defaultBuId || org?.businessUnits[0]?.buId || '');
      setName('');
      setEmail('');
      setMonthlyUsdLimit('1500');
    } else if (state.kind === 'user') {
      const targetOrgId = state.defaultOrgId || organizations[0]?.orgId || '';
      const org = organizations.find((o) => o.orgId === targetOrgId) ?? organizations[0];
      const bu =
        org?.businessUnits.find((b) => b.buId === state.defaultBuId) ?? org?.businessUnits[0];
      const team = bu?.teams.find((t) => t.teamId === state.defaultTeamId) ?? bu?.teams[0];
      setOrgId(org?.orgId ?? '');
      setBuId(bu?.buId ?? '');
      setTeamId(team?.teamId ?? '');
      setName('');
      setEmail('');
      setRole('developer');
      setStatus('active');
      setIdpProvider('entra_id');
      setMonthlyUsdLimit('250');
      setDailyUsdLimit('35');
    } else if (state.kind === 'edit-user') {
      setOrgId(state.user.orgId);
      setBuId(state.user.buId);
      setTeamId(state.user.teamId);
      setName(state.user.displayName);
      setEmail(state.user.email);
      setRole(state.user.role);
      setStatus(state.user.userStatus);
    }
  }, [state, organizations]);

  // Keep teamId valid when switching BU
  useEffect(() => {
    if (!state || (state.kind !== 'user' && state.kind !== 'edit-user')) return;
    if (availableTeams.length > 0 && !availableTeams.some((t) => t.teamId === teamId)) {
      setTeamId(availableTeams[0].teamId);
    }
  }, [availableTeams, teamId, state]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!state) return;
    setError(null);
    setSaving(true);

    try {
      if (state.kind === 'bu') {
        await createBusinessUnit({
          orgId,
          buId: slugId.trim() || undefined,
          name: name.trim(),
          costCenter: costCenter.trim() || null,
          buAdminEmail: email.trim() || null,
          monthlyUsdLimit: monthlyUsdLimit ? Number(monthlyUsdLimit) : undefined,
        });
        pushToast({
          variant: 'success',
          title: `Business Unit "${name.trim()}" created`,
          description: 'Initial budget policy provisioned and added to hierarchy.',
        });
      } else if (state.kind === 'team') {
        await createTeam({
          orgId,
          buId,
          teamId: slugId.trim() || undefined,
          name: name.trim(),
          managerEmail: email.trim(),
          monthlyUsdLimit: monthlyUsdLimit ? Number(monthlyUsdLimit) : undefined,
        });
        pushToast({
          variant: 'success',
          title: `Team "${name.trim()}" created`,
          description: 'Assigned to Business Unit with active monthly budget guardrail.',
        });
      } else if (state.kind === 'user') {
        await createUser({
          orgId,
          buId,
          teamId,
          displayName: name.trim(),
          email: email.trim().toLowerCase(),
          role,
          status,
          idpProvider,
          monthlyUsdLimit: monthlyUsdLimit ? Number(monthlyUsdLimit) : undefined,
          dailyUsdLimit: dailyUsdLimit.trim() !== '' ? Number(dailyUsdLimit) : null,
        });
        pushToast({
          variant: 'success',
          title: `Provisioned ${name.trim()}`,
          description: 'User account and budget ceilings are immediately active.',
        });
      } else if (state.kind === 'edit-user') {
        await updateUser(state.user.userId, {
          displayName: name.trim(),
          buId,
          teamId,
          role,
          status,
        });
        pushToast({
          variant: 'success',
          title: `Updated ${name.trim()}`,
          description: 'Team assignment, role, and lifecycle status saved.',
        });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed');
    } finally {
      setSaving(false);
    }
  }

  const titleMap = {
    bu: 'New Business Unit',
    team: 'New Engineering Team',
    user: 'Provision User',
    'edit-user': 'Edit & Reassign User',
  };

  const subtitleMap = {
    bu: 'Create a top-level cost center under your Organization with its own monthly ceiling.',
    team: 'Create a team under a Business Unit with manager approval routing.',
    user: 'Bind a developer identity to a BU/Team with personal monthly & daily loop guardrails.',
    'edit-user': 'Reassign BU/Team membership, change RBAC role, or suspend/reactivate account.',
  };

  return (
    <SlideOverDrawer
      open={state !== null}
      onClose={onClose}
      title={state ? titleMap[state.kind] : ''}
      subtitle={state ? subtitleMap[state.kind] : undefined}
      testId="create-entity-drawer"
      footer={
        <>
          <button
            type="button"
            id="entity-cancel-btn"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="entity-crud-form"
            id="entity-submit-btn"
            data-testid="entity-submit-btn"
            className="ledger-btn-primary"
            disabled={saving}
          >
            {state?.kind === 'bu' ? <Building2 className="h-3.5 w-3.5" /> : null}
            {state?.kind === 'team' ? <Users className="h-3.5 w-3.5" /> : null}
            {state?.kind === 'user' || state?.kind === 'edit-user' ? (
              <UserPlus className="h-3.5 w-3.5" />
            ) : null}
            {saving
              ? 'Saving…'
              : state?.kind === 'edit-user'
                ? 'Save Changes'
                : state
                  ? titleMap[state.kind]
                  : 'Create'}
          </button>
        </>
      }
    >
      {state ? (
        <form id="entity-crud-form" onSubmit={handleSubmit} className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          {state.kind !== 'edit-user' && organizations.length > 1 ? (
            <div>
              <label
                htmlFor="entity-org"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Organization
              </label>
              <select
                id="entity-org"
                value={orgId}
                onChange={(e) => setOrgId(e.target.value)}
                className="ledger-input"
              >
                {organizations.map((org) => (
                  <option key={org.orgId} value={org.orgId}>
                    {org.name} ({org.orgId})
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {state.kind !== 'bu' ? (
            <div>
              <label
                htmlFor="entity-bu"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Business Unit
              </label>
              <select
                id="entity-bu"
                data-testid="entity-bu-select"
                value={buId}
                onChange={(e) => setBuId(e.target.value)}
                required
                className="ledger-input"
              >
                {availableBUs.map((bu) => (
                  <option key={bu.buId} value={bu.buId}>
                    {bu.name} ({bu.buId})
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {state.kind === 'user' || state.kind === 'edit-user' ? (
            <div>
              <label
                htmlFor="entity-team"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Team
              </label>
              <select
                id="entity-team"
                data-testid="entity-team-select"
                value={teamId}
                onChange={(e) => setTeamId(e.target.value)}
                required
                className="ledger-input"
              >
                {availableTeams.map((team) => (
                  <option key={team.teamId} value={team.teamId}>
                    {team.name} ({team.teamId})
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div>
            <label
              htmlFor="entity-name"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              {state.kind === 'user' || state.kind === 'edit-user'
                ? 'Full Display Name'
                : state.kind === 'bu'
                  ? 'Business Unit Name'
                  : 'Team Name'}
            </label>
            <input
              id="entity-name"
              data-testid="entity-name-input"
              type="text"
              required
              minLength={2}
              placeholder={
                state.kind === 'bu'
                  ? 'e.g. Cloud Infrastructure'
                  : state.kind === 'team'
                    ? 'e.g. Payments Core'
                    : 'e.g. Jordan Kim'
              }
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="ledger-input"
            />
          </div>

          {state.kind === 'bu' || state.kind === 'team' ? (
            <div>
              <label
                htmlFor="entity-slug"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Slug Identifier <span className="text-ink-muted">(optional — auto-generated if blank)</span>
              </label>
              <input
                id="entity-slug"
                type="text"
                placeholder={state.kind === 'bu' ? 'bu-cloud-infra' : 'team-payments-core'}
                value={slugId}
                onChange={(e) => setSlugId(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          ) : null}

          {state.kind === 'bu' ? (
            <div>
              <label
                htmlFor="entity-cost-center"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Finance Cost Center Code
              </label>
              <input
                id="entity-cost-center"
                type="text"
                placeholder="CC-4120"
                value={costCenter}
                onChange={(e) => setCostCenter(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          ) : null}

          <div>
            <label
              htmlFor="entity-email"
              className="mb-1.5 block text-xs font-medium text-ink-secondary"
            >
              {state.kind === 'bu'
                ? 'BU Admin Email (optional)'
                : state.kind === 'team'
                  ? 'Team Manager Email'
                  : 'Corporate Email'}
            </label>
            <input
              id="entity-email"
              data-testid="entity-email-input"
              type="email"
              required={state.kind === 'team' || state.kind === 'user'}
              disabled={state.kind === 'edit-user'}
              placeholder="name@acme-enterprise.internal"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>

          {state.kind === 'user' || state.kind === 'edit-user' ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="entity-role"
                  className="mb-1.5 block text-xs font-medium text-ink-secondary"
                >
                  Role
                </label>
                <select
                  id="entity-role"
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="ledger-input"
                >
                  <option value="developer">Developer</option>
                  <option value="team_manager">Team Manager</option>
                  <option value="bu_admin">BU Admin</option>
                  <option value="org_admin">Org Admin</option>
                  <option value="finops_viewer">FinOps Viewer</option>
                </select>
              </div>

              {state.kind === 'user' ? (
                <div>
                  <label
                    htmlFor="entity-idp"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    Identity Provider
                  </label>
                  <select
                    id="entity-idp"
                    value={idpProvider}
                    onChange={(e) => setIdpProvider(e.target.value as IdpProvider)}
                    className="ledger-input"
                  >
                    <option value="gcp_cloud_identity">Google Cloud Identity</option>
                    <option value="entra_id">Microsoft Entra ID</option>
                    <option value="generic_oidc">Generic OIDC SSO</option>
                    <option value="standalone_local">Standalone Local (No IdP)</option>
                  </select>
                </div>
              ) : (
                <div>
                  <label
                    htmlFor="entity-status"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    Account Status
                  </label>
                  <select
                    id="entity-status"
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
          ) : null}

          {state.kind !== 'edit-user' ? (
            <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="entity-monthly-limit"
                  className="mb-1.5 block text-xs font-medium text-ink-secondary"
                >
                  Initial Monthly Ceiling (USD)
                </label>
                <input
                  id="entity-monthly-limit"
                  data-testid="entity-monthly-limit-input"
                  type="number"
                  step="1"
                  min="0"
                  value={monthlyUsdLimit}
                  onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>

              {state.kind === 'user' ? (
                <div>
                  <label
                    htmlFor="entity-daily-limit"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    Daily Loop Guardrail (USD)
                  </label>
                  <input
                    id="entity-daily-limit"
                    type="number"
                    step="1"
                    min="0"
                    value={dailyUsdLimit}
                    onChange={(e) => setDailyUsdLimit(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
