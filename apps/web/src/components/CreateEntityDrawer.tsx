import { useEffect, useMemo, useState } from 'react';
import type {
  BusinessUnitNode,
  IdpProvider,
  OpsCapabilities,
  OrgNode,
  TeamNode,
  UserNode,
  UserRole,
  UserStatus,
} from '@agy/shared';
import { Check, Copy, Eye, EyeOff, RefreshCw } from 'lucide-react';
import {
  createBusinessUnit,
  createTeam,
  createUser,
  setUserPassword,
  updateBusinessUnit,
  updateOrganization,
  updateTeam,
  updateUser,
} from '../api/client';
import { formatDisplayCurrency, formatSpendPrecise, pluralize } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { FactList } from './ui/Page';

export type EntityDrawerState =
  | { kind: 'edit-org'; org: OrgNode }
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
  capabilities?: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  onClose: () => void;
  onSaved: () => void;
}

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

const UPPER_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER_CHARS = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT_CHARS = '23456789';
const SYMBOL_CHARS = '!@#$%^&*-_=+';
const ALL_PASSWORD_CHARS = `${UPPER_CHARS}${LOWER_CHARS}${DIGIT_CHARS}${SYMBOL_CHARS}`;

function generateStrongPassword(length = 16): string {
  const targetLen = Math.max(12, length);
  const bytes = new Uint32Array(targetLen * 2);
  window.crypto.getRandomValues(bytes);
  const chars: string[] = [
    UPPER_CHARS[bytes[0] % UPPER_CHARS.length],
    LOWER_CHARS[bytes[1] % LOWER_CHARS.length],
    DIGIT_CHARS[bytes[2] % DIGIT_CHARS.length],
    SYMBOL_CHARS[bytes[3] % SYMBOL_CHARS.length],
  ];
  for (let i = chars.length; i < targetLen; i += 1) {
    chars.push(ALL_PASSWORD_CHARS[bytes[i] % ALL_PASSWORD_CHARS.length]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = bytes[targetLen + i] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function isLocalIdpProvider(provider: IdpProvider | undefined): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function CreateEntityDrawer({
  state,
  organizations,
  actorRole = null,
  capabilities = null,
  isOrgAdmin,
  onClose,
  onSaved,
}: CreateEntityDrawerProps) {
  const { pushToast } = useToast();
  const canAssignOrgAdmin =
    actorRole === 'bu_admin'
      ? false
      : isOrgAdmin !== undefined
        ? isOrgAdmin
        : !actorRole || actorRole === 'org_admin';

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
  const [idpProvider, setIdpProvider] = useState<IdpProvider>('standalone_local');
  const [initialPassword, setInitialPassword] = useState('');
  const [showInitialPassword, setShowInitialPassword] = useState(false);
  const [copiedInitialPassword, setCopiedInitialPassword] = useState(false);

  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [copiedResetPassword, setCopiedResetPassword] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const [userHasLocalPassword, setUserHasLocalPassword] = useState(false);

  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('');
  const [dailyUsdLimit, setDailyUsdLimit] = useState('');
  const [expiresAtDate, setExpiresAtDate] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedOrg = useMemo(
    () => organizations.find((o) => o.orgId === orgId) ?? organizations[0],
    [organizations, orgId],
  );
  const availableUnits = useMemo(() => selectedOrg?.businessUnits ?? [], [selectedOrg]);
  const selectedUnit = useMemo(
    () => availableUnits.find((b) => b.buId === buId) ?? availableUnits[0],
    [availableUnits, buId],
  );
  const availableTeams = useMemo(() => selectedUnit?.teams ?? [], [selectedUnit]);

  useEffect(() => {
    if (!state) return;
    setError(null);
    setSlugId('');
    setCostCenter('');
    setDailyUsdLimit('');
    setExpiresAtDate('');
    setInitialPassword('');
    setShowInitialPassword(false);
    setCopiedInitialPassword(false);
    setResetPanelOpen(false);
    setResetPassword('');
    setShowResetPassword(false);
    setCopiedResetPassword(false);
    setResetPasswordError(null);
    setUserHasLocalPassword(false);

    if (state.kind === 'edit-org') {
      setOrgId(state.org.orgId);
      setName(state.org.name);
      setCostCenter(state.org.costCenter ?? '');
      setEntityStatus(state.org.active ? 'active' : 'inactive');
    } else if (state.kind === 'bu') {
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
      setEntityStatus(state.bu.active ? 'active' : 'inactive');
    } else if (state.kind === 'team') {
      const targetOrgId = state.defaultOrgId || organizations[0]?.orgId || '';
      const org = organizations.find((o) => o.orgId === targetOrgId) ?? organizations[0];
      const defaultUnit =
        org?.businessUnits.find((b) => b.buId === state.defaultBuId) ??
        org?.businessUnits.find((b) => b.active) ??
        org?.businessUnits[0];
      setOrgId(org?.orgId ?? '');
      setBuId(defaultUnit?.buId ?? '');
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
      const unit =
        org?.businessUnits.find((b) => b.buId === state.defaultBuId) ??
        org?.businessUnits.find((b) => b.active) ??
        org?.businessUnits[0];
      const team =
        unit?.teams.find((t) => t.teamId === state.defaultTeamId) ??
        unit?.teams.find((t) => t.active) ??
        unit?.teams[0];
      setOrgId(org?.orgId ?? '');
      setBuId(unit?.buId ?? '');
      setTeamId(team?.teamId ?? '');
      setName('');
      setEmail('');
      setRole('developer');
      setStatus('active');
      const defaultProvider: IdpProvider =
        !capabilities?.activeIdpProvider || isLocalIdpProvider(capabilities.activeIdpProvider)
          ? 'standalone_local'
          : capabilities.activeIdpProvider;
      setIdpProvider(defaultProvider);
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
      setIdpProvider(state.user.idpProvider);
      setUserHasLocalPassword(Boolean(state.user.hasLocalPassword));
    }
  }, [state, organizations, capabilities?.activeIdpProvider]);

  useEffect(() => {
    if (!state || (state.kind !== 'user' && state.kind !== 'edit-user')) return;
    if (availableTeams.length > 0 && !availableTeams.some((t) => t.teamId === teamId)) {
      const nextTeam = availableTeams.find((t) => t.active) ?? availableTeams[0];
      setTeamId(nextTeam.teamId);
    }
  }, [availableTeams, teamId, state]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!state) return;
    setError(null);
    setSaving(true);

    try {
      if (state.kind === 'edit-org') {
        await updateOrganization(state.org.orgId, {
          name: name.trim(),
          costCenter: costCenter.trim() || null,
        });
        pushToast({
          variant: 'success',
          title: `Updated "${name.trim()}"`,
        });
      } else if (state.kind === 'bu') {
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
          title: `Added business unit "${name.trim()}"`,
          description: 'Its monthly budget cap is active right away.',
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
          title: `Updated business unit "${name.trim()}"`,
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
          title: `Added team "${name.trim()}"`,
          description: 'Its monthly budget cap is active right away.',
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
          title: `Updated team "${name.trim()}"`,
        });
      } else if (state.kind === 'user') {
        const trimmedPassword = initialPassword.trim();
        if (
          isLocalIdpProvider(idpProvider) &&
          trimmedPassword.length > 0 &&
          trimmedPassword.length < 10
        ) {
          setError('Password must be at least 10 characters.');
          setSaving(false);
          return;
        }
        await createUser({
          orgId,
          buId,
          teamId,
          displayName: name.trim(),
          email: email.trim().toLowerCase(),
          role,
          status,
          idpProvider,
          ...(isLocalIdpProvider(idpProvider) && trimmedPassword
            ? { password: trimmedPassword }
            : {}),
          monthlyUsdLimit: monthlyUsdLimit ? Number(monthlyUsdLimit) : undefined,
          dailyUsdLimit: dailyUsdLimit.trim() !== '' ? Number(dailyUsdLimit) : null,
        });
        pushToast({
          variant: 'success',
          title: `Added ${name.trim()}`,
          description:
            isLocalIdpProvider(idpProvider) && trimmedPassword
              ? 'Account, password, and budget caps are active right away.'
              : 'Account and budget caps are active right away.',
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
          description: 'Team, role, and account status were saved.',
        });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save changes. Try again.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveResetPassword() {
    if (state?.kind !== 'edit-user') return;
    const trimmed = resetPassword.trim();
    if (trimmed.length < 10) {
      setResetPasswordError('Password must be at least 10 characters.');
      return;
    }
    setResetPasswordError(null);
    setSavingPassword(true);
    try {
      await setUserPassword(state.user.userId, trimmed);
      setUserHasLocalPassword(true);
      setResetPassword('');
      setResetPanelOpen(false);
      pushToast({
        variant: 'success',
        title: `Password updated for ${state.user.displayName}`,
        description: 'They can sign in with the new password right away.',
      });
      onSaved();
    } catch (err) {
      setResetPasswordError(err instanceof Error ? err.message : 'Could not update password.');
    } finally {
      setSavingPassword(false);
    }
  }

  async function copyToClipboard(text: string, target: 'initial' | 'reset') {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (target === 'initial') {
        setCopiedInitialPassword(true);
        window.setTimeout(() => setCopiedInitialPassword(false), 1800);
      } else {
        setCopiedResetPassword(true);
        window.setTimeout(() => setCopiedResetPassword(false), 1800);
      }
    } catch {
      pushToast({
        variant: 'warning',
        title: 'Could not copy automatically',
        description: 'Copy the password directly from the field.',
      });
    }
  }

  const titleMap = {
    'edit-org': 'Edit organization',
    bu: 'Add business unit',
    'edit-bu': 'Edit business unit',
    team: 'Add team',
    'edit-team': 'Edit team',
    user: 'Add person',
    'edit-user': 'Edit person',
  };

  const subtitleMap = {
    'edit-org': 'Update the organization name and finance cost centre.',
    bu: 'Create a business unit with its own monthly budget cap.',
    'edit-bu': 'Update the business unit name, cost centre, owner, or status.',
    team: 'Create a team inside a business unit with its own monthly cap.',
    'edit-team': 'Rename the team, move it to another unit, change its manager, or archive it.',
    user: 'Give someone access in a team with their own monthly and daily caps.',
    'edit-user': 'Move someone to another team, change their role, or update their status.',
  };

  const isEditMode =
    state?.kind === 'edit-org' ||
    state?.kind === 'edit-bu' ||
    state?.kind === 'edit-team' ||
    state?.kind === 'edit-user';
  const isEditingSyncedUser =
    state?.kind === 'edit-user' && !isLocalIdpProvider(state.user.idpProvider);
  const isRoleDirectoryManaged =
    isEditingSyncedUser && capabilities?.roleManagementMode !== 'platform_managed';
  const canResetLocalPassword =
    state?.kind === 'edit-user' &&
    (isLocalIdpProvider(state.user.idpProvider) || userHasLocalPassword);

  const existingMetrics =
    state?.kind === 'edit-org'
      ? state.org
      : state?.kind === 'edit-bu'
        ? state.bu
        : state?.kind === 'edit-team'
          ? state.team
          : state?.kind === 'edit-user'
            ? state.user
            : null;

  const summaryFacts = existingMetrics
    ? [
        {
          label: 'Used this month',
          value: `${formatSpendPrecise(existingMetrics.monthlySpendUsd)} (${pluralize(existingMetrics.requestCount, 'request')})`,
        },
        {
          label: 'Monthly cap',
          value: existingMetrics.policy.monthlyUncapped
            ? 'No cap'
            : formatDisplayCurrency(existingMetrics.effectiveLimitUsd, { decimals: 0 }),
        },
      ]
    : [];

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
            {saving
              ? 'Saving…'
              : isEditMode
                ? 'Save changes'
                : state
                  ? titleMap[state.kind]
                  : 'Save'}
          </button>
        </>
      }
    >
      {state ? (
        <form id="entity-crud-form" onSubmit={handleSubmit} className="space-y-5">
          {summaryFacts.length > 0 ? (
            <FactList items={summaryFacts} className="border-y border-line" />
          ) : null}

          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {error}
            </div>
          ) : null}

          {isEditingSyncedUser ? (
            <p
              data-testid="edit-user-idp-managed-notice"
              className="border-l-2 border-line-strong pl-3 text-small text-mid"
            >
              This account is synced from your company sign-in directory. Fields marked “Synced” may
              be updated on the next directory sync; manual suspensions stay in place.
            </p>
          ) : null}

          {(!isEditMode && organizations.length > 1) ||
          (state.kind !== 'edit-org' && state.kind !== 'bu' && state.kind !== 'edit-bu') ? (
            <section className="space-y-4">
              <h3 className="text-body font-semibold text-ink">Placement</h3>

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
                        {org.name}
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
                    <label htmlFor="entity-bu" className="text-caption font-medium text-mid">
                      Business unit
                    </label>
                    {isEditingSyncedUser ? (
                      <span className="text-caption text-muted">Synced</span>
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
                    {availableUnits.map((unit) => (
                      <option
                        key={unit.buId}
                        value={unit.buId}
                        disabled={!unit.active && unit.buId !== buId}
                      >
                        {unit.name}
                        {!unit.active ? ' (archived)' : ''}
                      </option>
                    ))}
                  </select>
                  {state.kind === 'edit-team' ? (
                    <p className="ledger-hint">
                      Moving this team moves all of its members into the chosen unit right away.
                    </p>
                  ) : null}
                </div>
              ) : null}

              {state.kind === 'user' || state.kind === 'edit-user' ? (
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label htmlFor="entity-team" className="text-caption font-medium text-mid">
                      Team
                    </label>
                    {isEditingSyncedUser ? (
                      <span className="text-caption text-muted">Synced</span>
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
                      <option
                        key={team.teamId}
                        value={team.teamId}
                        disabled={!team.active && team.teamId !== teamId}
                      >
                        {team.name}
                        {!team.active ? ' (archived)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="space-y-4 border-t border-line pt-4">
            <h3 className="text-body font-semibold text-ink">Details</h3>

            <div>
              <label htmlFor="entity-name" className="ledger-label">
                {state.kind === 'edit-org'
                  ? 'Organization name'
                  : state.kind === 'user' || state.kind === 'edit-user'
                    ? 'Full name'
                    : state.kind === 'bu' || state.kind === 'edit-bu'
                      ? 'Business unit name'
                      : 'Team name'}
              </label>
              <input
                id="entity-name"
                data-testid="entity-name-input"
                type="text"
                required
                minLength={2}
                placeholder={
                  state.kind === 'edit-org'
                    ? 'e.g. Acme Engineering'
                    : state.kind === 'bu' || state.kind === 'edit-bu'
                      ? 'e.g. Core Platform'
                      : state.kind === 'team' || state.kind === 'edit-team'
                        ? 'e.g. Payments Core'
                        : 'e.g. Jordan Kim'
                }
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="ledger-input"
              />
            </div>

            {state.kind === 'edit-org' ? (
              <div>
                <label htmlFor="entity-org-id" className="ledger-label">
                  Organization ID
                </label>
                <input
                  id="entity-org-id"
                  data-testid="entity-org-id"
                  type="text"
                  value={state.org.orgId}
                  disabled
                  readOnly
                  className="ledger-input font-code"
                />
                <p className="ledger-hint">Cannot be changed after setup.</p>
              </div>
            ) : null}

            {state.kind === 'bu' || state.kind === 'team' ? (
              <div>
                <label htmlFor="entity-slug" className="ledger-label">
                  Short ID (optional)
                </label>
                <input
                  id="entity-slug"
                  type="text"
                  placeholder={state.kind === 'bu' ? 'bu-core-platform' : 'team-payments-core'}
                  value={slugId}
                  onChange={(e) => setSlugId(e.target.value)}
                  className="ledger-input font-code"
                />
                <p className="ledger-hint">Generated from the name if you leave this blank.</p>
              </div>
            ) : null}

            {state.kind === 'edit-org' || state.kind === 'bu' || state.kind === 'edit-bu' ? (
              <div>
                <label htmlFor="entity-cost-center" className="ledger-label">
                  Cost centre code (optional)
                </label>
                <input
                  id="entity-cost-center"
                  data-testid="entity-cost-center-input"
                  type="text"
                  placeholder="CC-4120"
                  value={costCenter}
                  onChange={(e) => setCostCenter(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Used on monthly chargeback reports.</p>
              </div>
            ) : null}

            {state.kind !== 'edit-org' ? (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label htmlFor="entity-email" className="text-caption font-medium text-mid">
                    {state.kind === 'bu' || state.kind === 'edit-bu'
                      ? 'Unit owner email (optional)'
                      : state.kind === 'team' || state.kind === 'edit-team'
                        ? 'Team manager email'
                        : 'Work email'}
                  </label>
                  {isEditingSyncedUser ? (
                    <span className="text-caption text-muted">Synced</span>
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
                  className="ledger-input"
                />
              </div>
            ) : null}

            {state.kind === 'team' || state.kind === 'edit-team' ? (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="entity-team-expires-at"
                    className="text-caption font-medium text-mid"
                  >
                    End date for temporary group (optional)
                  </label>
                  {expiresAtDate ? (
                    <button
                      type="button"
                      onClick={() => setExpiresAtDate('')}
                      className="text-caption font-medium text-plot hover:underline"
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
                  Leave blank for an ongoing team. Useful for short pilots or contractor groups.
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
                  <option value="inactive">Archived</option>
                </select>
                {entityStatus === 'inactive' ? (
                  <p className="mt-1.5 text-small text-status-alert">
                    {state.kind === 'edit-bu' && state.bu.userCount > 0
                      ? `${pluralize(state.bu.userCount, 'person', 'people')} still belong to this unit. Move them before archiving.`
                      : state.kind === 'edit-team' && state.team.userCount > 0
                        ? `${pluralize(state.team.userCount, 'person', 'people')} still belong to this team. Past spend stays visible when you show archived teams.`
                        : 'Archiving hides this from new assignments while keeping past spend records.'}
                  </p>
                ) : null}
              </div>
            ) : null}

            {state.kind === 'user' || state.kind === 'edit-user' ? (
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
                  <div
                    data-testid="entity-initial-password-section"
                    className="space-y-2 border-t border-line pt-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="entity-initial-password"
                        className="text-caption font-medium text-mid"
                      >
                        Initial password (optional)
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          id="btn-generate-initial-password"
                          data-testid="btn-generate-initial-password"
                          onClick={() => {
                            const pwd = generateStrongPassword(16);
                            setInitialPassword(pwd);
                            setShowInitialPassword(true);
                            setCopiedInitialPassword(false);
                          }}
                          className="ledger-btn-secondary h-8 px-2.5 text-caption"
                        >
                          <RefreshCw className="size-3" strokeWidth={1.8} aria-hidden="true" />
                          Generate
                        </button>
                        <button
                          type="button"
                          id="btn-copy-initial-password"
                          data-testid="btn-copy-initial-password"
                          disabled={!initialPassword}
                          onClick={() => void copyToClipboard(initialPassword, 'initial')}
                          className="ledger-btn-secondary h-8 px-2.5 text-caption disabled:opacity-45"
                        >
                          {copiedInitialPassword ? (
                            <Check className="size-3 text-positive" strokeWidth={2} aria-hidden="true" />
                          ) : (
                            <Copy className="size-3" strokeWidth={1.8} aria-hidden="true" />
                          )}
                          {copiedInitialPassword ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                    <div className="relative">
                      <input
                        id="entity-initial-password"
                        data-testid="entity-initial-password-input"
                        type={showInitialPassword ? 'text' : 'password'}
                        minLength={initialPassword ? 10 : undefined}
                        autoComplete="new-password"
                        placeholder="At least 10 characters"
                        value={initialPassword}
                        onChange={(e) => setInitialPassword(e.target.value)}
                        className="ledger-input pr-10 font-code"
                      />
                      <button
                        type="button"
                        aria-label={showInitialPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowInitialPassword((v) => !v)}
                        className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:text-ink"
                      >
                        {showInitialPassword ? (
                          <EyeOff className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                        ) : (
                          <Eye className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    <p className="ledger-hint">
                      Lets this person sign in immediately with email and password.
                    </p>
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

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label
                            htmlFor="entity-reset-password"
                            className="text-caption font-medium text-mid"
                          >
                            New password (at least 10 characters)
                          </label>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              id="btn-generate-reset-password"
                              data-testid="btn-generate-reset-password"
                              onClick={() => {
                                const pwd = generateStrongPassword(16);
                                setResetPassword(pwd);
                                setShowResetPassword(true);
                                setCopiedResetPassword(false);
                                setResetPasswordError(null);
                              }}
                              className="ledger-btn-secondary h-8 px-2.5 text-caption"
                            >
                              <RefreshCw className="size-3" strokeWidth={1.8} aria-hidden="true" />
                              Generate
                            </button>
                            <button
                              type="button"
                              id="btn-copy-reset-password"
                              data-testid="btn-copy-reset-password"
                              disabled={!resetPassword}
                              onClick={() => void copyToClipboard(resetPassword, 'reset')}
                              className="ledger-btn-secondary h-8 px-2.5 text-caption disabled:opacity-45"
                            >
                              {copiedResetPassword ? (
                                <Check className="size-3 text-positive" strokeWidth={2} aria-hidden="true" />
                              ) : (
                                <Copy className="size-3" strokeWidth={1.8} aria-hidden="true" />
                              )}
                              {copiedResetPassword ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                        </div>

                        <div className="relative">
                          <input
                            id="entity-reset-password"
                            data-testid="entity-reset-password-input"
                            type={showResetPassword ? 'text' : 'password'}
                            autoComplete="new-password"
                            placeholder="Enter or generate a password"
                            value={resetPassword}
                            onChange={(e) => {
                              setResetPassword(e.target.value);
                              setResetPasswordError(null);
                            }}
                            className="ledger-input pr-10 font-code"
                          />
                          <button
                            type="button"
                            aria-label={showResetPassword ? 'Hide new password' : 'Show new password'}
                            onClick={() => setShowResetPassword((v) => !v)}
                            className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:text-ink"
                          >
                            {showResetPassword ? (
                              <EyeOff className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                            ) : (
                              <Eye className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                            )}
                          </button>
                        </div>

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
            ) : null}
          </section>

          {!isEditMode ? (
            <section className="space-y-3 border-t border-line pt-4">
              <h3 className="text-body font-semibold text-ink">Starting budget cap</h3>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="entity-monthly-limit" className="ledger-label">
                    Monthly cap (USD)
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
                  <p className="ledger-hint">Can be adjusted any time.</p>
                </div>

                {state.kind === 'user' ? (
                  <div>
                    <label htmlFor="entity-daily-limit" className="ledger-label">
                      Daily cap (USD)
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
                    <p className="ledger-hint">Stops runaway loops overnight.</p>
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
