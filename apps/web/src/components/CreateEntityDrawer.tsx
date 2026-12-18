import { useEffect, useMemo, useState } from 'react';
import type {
  BusinessUnitNode,
  IdpProvider,
  OrgNode,
  TeamNode,
  UserNode,
  UserRole,
  UserStatus,
} from '@agy/shared';
import {
  Building2,
  DollarSign,
  Flame,
  Layers,
  Save,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  createBusinessUnit,
  createTeam,
  createUser,
  updateBusinessUnit,
  updateTeam,
  updateUser,
} from '../api/client';
import { formatCurrency, formatSpendPrecise, pluralize } from '../utils/format';
import { PropertyGridRow } from './preline/PrelinePrimitives';
import { SlideOverDrawer } from './SlideOverDrawer';
import { BudgetStatusTag, StatusTag, UserStatusTag } from './StatusTag';
import { useToast } from './ToastProvider';

export type EntityDrawerState =
  | { kind: 'bu'; defaultOrgId: string }
  | { kind: 'edit-bu'; bu: BusinessUnitNode }
  | { kind: 'team'; defaultOrgId: string; defaultBuId?: string }
  | { kind: 'edit-team'; team: TeamNode }
  | { kind: 'user'; defaultOrgId: string; defaultBuId?: string; defaultTeamId?: string }
  | { kind: 'edit-user'; user: UserNode }
  | null;

interface CreateEntityDrawerProps {
  state: EntityDrawerState;
  organizations: OrgNode[];
  actorRole?: UserRole | null;
  onClose: () => void;
  onSaved: () => void;
}

export function CreateEntityDrawer({
  state,
  organizations,
  actorRole = null,
  onClose,
  onSaved,
}: CreateEntityDrawerProps) {
  const { pushToast } = useToast();
  const isBuAdminOnly = actorRole === 'bu_admin';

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
  const [entityStatus, setEntityStatus] = useState<'active' | 'inactive'>('active');
  const [idpProvider, setIdpProvider] = useState<IdpProvider>('gcp_cloud_identity');
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('');
  const [dailyUsdLimit, setDailyUsdLimit] = useState('');
  const [expiresAtDate, setExpiresAtDate] = useState('');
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
    setExpiresAtDate('');

    if (state.kind === 'bu') {
      setOrgId(state.defaultOrgId || organizations[0]?.orgId || '');
      setName('');
      setEmail('');
      setEntityStatus('active');
      setMonthlyUsdLimit('5000');
    } else if (state.kind === 'edit-bu') {
      setOrgId(state.bu.orgId);
      setBuId(state.bu.buId);
      setName(state.bu.name);
      setCostCenter(state.bu.costCenter ?? '');
      setEmail(state.bu.buAdminEmail ?? '');
      setEntityStatus('active');
    } else if (state.kind === 'team') {
      const targetOrgId = state.defaultOrgId || organizations[0]?.orgId || '';
      const org = organizations.find((o) => o.orgId === targetOrgId) ?? organizations[0];
      setOrgId(org?.orgId ?? '');
      setBuId(state.defaultBuId || org?.businessUnits[0]?.buId || '');
      setName('');
      setEmail('');
      setEntityStatus('active');
      setMonthlyUsdLimit('1500');
    } else if (state.kind === 'edit-team') {
      setOrgId(state.team.orgId);
      setBuId(state.team.buId);
      setTeamId(state.team.teamId);
      setName(state.team.name);
      setEmail(state.team.managerEmail ?? '');
      setEntityStatus(state.team.active ? 'active' : 'inactive');
      setExpiresAtDate(state.team.expiresAt ? state.team.expiresAt.slice(0, 10) : '');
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
      setIdpProvider('gcp_cloud_identity');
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
      } else if (state.kind === 'edit-bu') {
        await updateBusinessUnit(state.bu.buId, {
          name: name.trim(),
          costCenter: costCenter.trim() || null,
          buAdminEmail: email.trim() || null,
          active: entityStatus === 'active',
        });
        pushToast({
          variant: 'success',
          title: `Business Unit "${name.trim()}" updated`,
        });
      } else if (state.kind === 'team') {
        await createTeam({
          orgId,
          buId,
          teamId: slugId.trim() || undefined,
          name: name.trim(),
          managerEmail: email.trim(),
          monthlyUsdLimit: monthlyUsdLimit ? Number(monthlyUsdLimit) : undefined,
          expiresAt: expiresAtDate.trim() ? `${expiresAtDate.trim()}T23:59:59Z` : null,
        });
        pushToast({
          variant: 'success',
          title: `Team "${name.trim()}" created`,
          description: 'Assigned to Business Unit with active monthly budget guardrail.',
        });
      } else if (state.kind === 'edit-team') {
        await updateTeam(state.team.teamId, {
          name: name.trim(),
          buId,
          managerEmail: email.trim(),
          active: entityStatus === 'active',
          expiresAt: expiresAtDate.trim() ? `${expiresAtDate.trim()}T23:59:59Z` : null,
        });
        pushToast({
          variant: 'success',
          title: `Team "${name.trim()}" updated`,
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
    'edit-bu': 'Edit Business Unit',
    team: 'New Engineering Team',
    'edit-team': 'Edit Engineering Team',
    user: 'Provision User',
    'edit-user': 'Edit & Reassign User',
  };

  const subtitleMap = {
    bu: 'Create a top-level cost center under your Organization with its own monthly ceiling.',
    'edit-bu': 'Update Business Unit name, finance cost center, owner email, or lifecycle status.',
    team: 'Create a team under a Business Unit with manager approval routing.',
    'edit-team': 'Rename team, move to another Business Unit, update manager email, or deactivate.',
    user: 'Bind a developer identity to a BU/Team with personal monthly & daily loop guardrails.',
    'edit-user': 'Reassign BU/Team membership, change RBAC role, or suspend/reactivate account.',
  };

  const isEditMode =
    state?.kind === 'edit-bu' || state?.kind === 'edit-team' || state?.kind === 'edit-user';
  const isEditingIdpManagedUser =
    state?.kind === 'edit-user' &&
    state.user.idpProvider !== 'standalone_local' &&
    state.user.idpProvider !== 'self_serve';

  const summaryScopeBadge =
    state?.kind === 'bu' || state?.kind === 'edit-bu'
      ? 'Business Unit'
      : state?.kind === 'team' || state?.kind === 'edit-team'
        ? 'Team'
        : 'User';

  const summaryEntityId =
    state?.kind === 'edit-bu'
      ? state.bu.buId
      : state?.kind === 'edit-team'
        ? state.team.teamId
        : state?.kind === 'edit-user'
          ? state.user.userId
          : null;

  const existingMetrics =
    state?.kind === 'edit-bu'
      ? state.bu
      : state?.kind === 'edit-team'
        ? state.team
        : state?.kind === 'edit-user'
          ? state.user
          : null;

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
            {isEditMode ? <Save className="size-3.5" strokeWidth={1.75} /> : null}
            {!isEditMode && state?.kind === 'bu' ? (
              <Building2 className="size-3.5" strokeWidth={1.75} />
            ) : null}
            {!isEditMode && state?.kind === 'team' ? (
              <Users className="size-3.5" strokeWidth={1.75} />
            ) : null}
            {!isEditMode && state?.kind === 'user' ? (
              <UserPlus className="size-3.5" strokeWidth={1.75} />
            ) : null}
            {saving
              ? 'Saving…'
              : isEditMode
                ? 'Save Changes'
                : state
                  ? titleMap[state.kind]
                  : 'Create'}
          </button>
        </>
      }
    >
      {state ? (
        <form id="entity-crud-form" onSubmit={handleSubmit} className="space-y-5">
          {/* Preline CRM Notion-Style PropertyGridRow Summary Header */}
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-1.5">
            <PropertyGridRow icon={<Layers className="size-3.5" />} label="Scope">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid uppercase">
                  {summaryScopeBadge}
                </span>
                <span className="truncate font-medium text-ink">
                  {name.trim() || (isEditMode ? 'Untitled' : `New ${summaryScopeBadge}`)}
                </span>
                {summaryEntityId ? (
                  <code className="font-mono-tabular text-[11px] text-muted">
                    {summaryEntityId}
                  </code>
                ) : selectedBU && state.kind !== 'bu' ? (
                  <span className="truncate text-[11px] text-muted">under {selectedBU.name}</span>
                ) : selectedOrg ? (
                  <span className="truncate text-[11px] text-muted">under {selectedOrg.name}</span>
                ) : null}
              </div>
            </PropertyGridRow>

            <PropertyGridRow icon={<Flame className="size-3.5" />} label="Current Burn">
              {existingMetrics ? (
                <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                  <span className="font-semibold text-ink">
                    {formatSpendPrecise(existingMetrics.monthlySpendUsd)}
                  </span>
                  <span className="text-[11px] text-muted">
                    MTD · {pluralize(existingMetrics.requestCount, 'req')}
                  </span>
                </div>
              ) : (
                <span className="font-mono-tabular text-xs text-muted">$0.00 (New provision)</span>
              )}
            </PropertyGridRow>

            <PropertyGridRow icon={<DollarSign className="size-3.5" />} label="Monthly Cap">
              {existingMetrics ? (
                <span className="font-mono-tabular font-semibold text-ink">
                  {existingMetrics.policy.monthlyUncapped
                    ? 'Uncapped'
                    : formatCurrency(existingMetrics.effectiveLimitUsd, 0)}
                </span>
              ) : (
                <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
                  <span className="font-semibold text-ink">
                    {monthlyUsdLimit ? formatCurrency(Number(monthlyUsdLimit) || 0, 0) : 'Default'}
                  </span>
                  {state.kind === 'user' && dailyUsdLimit.trim() !== '' ? (
                    <span className="text-[11px] text-muted">
                      · {formatCurrency(Number(dailyUsdLimit) || 0, 0)}/day
                    </span>
                  ) : null}
                </div>
              )}
            </PropertyGridRow>

            <PropertyGridRow
              icon={<ShieldCheck className="size-3.5" />}
              label="Guardrail Status"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {existingMetrics ? (
                  <>
                    <BudgetStatusTag status={existingMetrics.status} />
                    {state.kind === 'edit-user' ? (
                      <UserStatusTag status={status} />
                    ) : (
                      <StatusTag
                        label={entityStatus === 'active' ? 'Active' : 'Archived'}
                        tone={entityStatus === 'active' ? 'healthy' : 'neutral'}
                      />
                    )}
                  </>
                ) : (
                  <StatusTag label="Active on provision" tone="cobalt" />
                )}
              </div>
            </PropertyGridRow>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          {isEditingIdpManagedUser ? (
            <div
              data-testid="edit-user-idp-managed-notice"
              className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-mid"
            >
              <strong className="font-semibold text-ink">IdP-synced account:</strong> Fields tagged{' '}
              <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                IdP-managed
              </span>{' '}
              are synchronized from corporate directory group mappings and may be updated on the
              next IdP sync. Manual admin suspensions are preserved across sync runs.
            </div>
          ) : null}

          {/* Hierarchy Placement Section */}
          {(!isEditMode && organizations.length > 1) ||
          (state.kind !== 'bu' && state.kind !== 'edit-bu') ? (
            <section className="space-y-4 border-t border-line pt-4">
              <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                Hierarchy Placement
              </h3>

              {!isEditMode && organizations.length > 1 ? (
                <div>
                  <label htmlFor="entity-org" className="ledger-label">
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

              {state.kind === 'team' ||
              state.kind === 'user' ||
              state.kind === 'edit-team' ||
              state.kind === 'edit-user' ? (
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label htmlFor="entity-bu" className="block text-xs font-medium text-mid">
                      Business Unit
                    </label>
                    {isEditingIdpManagedUser ? (
                      <span className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                        IdP-managed
                      </span>
                    ) : null}
                  </div>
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
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label htmlFor="entity-team" className="block text-xs font-medium text-mid">
                      Team
                    </label>
                    {isEditingIdpManagedUser ? (
                      <span className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                        IdP-managed
                      </span>
                    ) : null}
                  </div>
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
            </section>
          ) : null}

          {/* Identity & Metadata Section */}
          <section className="space-y-4 border-t border-line pt-4">
            <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
              Identity &amp; Ownership
            </h3>

            <div>
              <label htmlFor="entity-name" className="ledger-label">
                {state.kind === 'user' || state.kind === 'edit-user'
                  ? 'Full Display Name'
                  : state.kind === 'bu' || state.kind === 'edit-bu'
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
                  state.kind === 'bu' || state.kind === 'edit-bu'
                    ? 'e.g. Cloud Infrastructure'
                    : state.kind === 'team' || state.kind === 'edit-team'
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
                <label htmlFor="entity-slug" className="ledger-label">
                  Slug Identifier
                </label>
                <input
                  id="entity-slug"
                  type="text"
                  placeholder={state.kind === 'bu' ? 'bu-cloud-infra' : 'team-payments-core'}
                  value={slugId}
                  onChange={(e) => setSlugId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Optional — auto-generated from name if left blank.</p>
              </div>
            ) : null}

            {state.kind === 'bu' || state.kind === 'edit-bu' ? (
              <div>
                <label htmlFor="entity-cost-center" className="ledger-label">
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
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="entity-email" className="ledger-label">
                  {state.kind === 'bu' || state.kind === 'edit-bu'
                    ? 'BU Admin Email'
                    : state.kind === 'team' || state.kind === 'edit-team'
                      ? 'Team Manager Email'
                      : 'Corporate Email'}
                </label>
                {isEditingIdpManagedUser ? (
                  <span className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                    IdP-managed
                  </span>
                ) : null}
              </div>
              <input
                id="entity-email"
                data-testid="entity-email-input"
                type="email"
                required={
                  state.kind === 'team' || state.kind === 'edit-team' || state.kind === 'user'
                }
                disabled={state.kind === 'edit-user'}
                placeholder="name@company.example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              {state.kind === 'bu' || state.kind === 'edit-bu' ? (
                <p className="ledger-hint">
                  Optional primary finance owner for this Business Unit.
                </p>
              ) : null}
            </div>

            {state.kind === 'team' || state.kind === 'edit-team' ? (
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="entity-team-expires-at" className="ledger-label">
                    Cohort Expiry Date (Optional)
                  </label>
                  {expiresAtDate ? (
                    <button
                      type="button"
                      onClick={() => setExpiresAtDate('')}
                      className="text-[11px] font-medium text-plot hover:underline"
                    >
                      Clear date
                    </button>
                  ) : null}
                </div>
                <input
                  id="entity-team-expires-at"
                  data-testid="entity-team-expires-at"
                  type="date"
                  value={expiresAtDate}
                  onChange={(e) => setExpiresAtDate(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">
                  Optional UTC end-of-day expiry for time-boxed cohorts or pilot grants (leave empty
                  for ongoing teams).
                </p>
              </div>
            ) : null}

            {state.kind === 'edit-bu' || state.kind === 'edit-team' ? (
              <div>
                <label htmlFor="entity-lifecycle-status" className="ledger-label">
                  Status
                </label>
                <select
                  id="entity-lifecycle-status"
                  value={entityStatus}
                  onChange={(e) => setEntityStatus(e.target.value as 'active' | 'inactive')}
                  className="ledger-input"
                >
                  <option value="active">Active</option>
                  <option value="inactive">Inactive (Archive from active hierarchy)</option>
                </select>
                {entityStatus === 'inactive' ? (
                  <p className="mt-1.5 rounded-lg border border-status-alert-border bg-status-alert-bg/60 px-2.5 py-1.5 text-[11.5px] text-status-alert">
                    {state.kind === 'edit-bu' && state.bu.userCount > 0
                      ? `Warning: ${state.bu.userCount.toLocaleString('en-US')} user(s) still belong to this Business Unit. Reassign active members before archiving.`
                      : state.kind === 'edit-team' && state.team.userCount > 0
                        ? `Warning: ${state.team.userCount.toLocaleString('en-US')} user(s) still belong to this Team. Historical MTD spend stays visible under archived teams.`
                        : 'Deactivating hides this scope from new assignments while preserving historical FinOps logs.'}
                  </p>
                ) : null}
              </div>
            ) : null}

            {state.kind === 'user' || state.kind === 'edit-user' ? (
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="entity-role" className="ledger-label">
                      Role
                    </label>
                    {isEditingIdpManagedUser ? (
                      <span className="rounded border border-line bg-well px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium text-mid">
                        IdP-managed
                      </span>
                    ) : null}
                  </div>
                  <select
                    id="entity-role"
                    value={role}
                    onChange={(e) => setRole(e.target.value as UserRole)}
                    className="ledger-input"
                  >
                    <option value="developer">Developer</option>
                    <option value="team_manager">Team Manager</option>
                    <option value="bu_admin">BU Admin</option>
                    {!isBuAdminOnly ? <option value="org_admin">Org Admin</option> : null}
                    <option value="finops_viewer">FinOps Viewer</option>
                  </select>
                </div>

                {state.kind === 'user' ? (
                  <div>
                    <label htmlFor="entity-idp" className="ledger-label">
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
                    <label htmlFor="entity-status" className="ledger-label">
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
          </section>

          {!isEditMode ? (
            <section className="space-y-3 border-t border-line pt-4">
              <h3 className="text-xs font-semibold tracking-[0.05em] text-muted uppercase">
                Initial Budget Guardrails
              </h3>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="entity-monthly-limit" className="ledger-label">
                    Monthly Ceiling (USD)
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
                  <p className="ledger-hint">Initial monthly budget allocation.</p>
                </div>

                {state.kind === 'user' ? (
                  <div>
                    <label htmlFor="entity-daily-limit" className="ledger-label">
                      Daily Loop Cap (USD)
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
                    <p className="ledger-hint">Protects against runaway agent loops.</p>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}
