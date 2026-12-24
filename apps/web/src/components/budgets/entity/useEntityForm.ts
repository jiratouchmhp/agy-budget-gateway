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
import {
  createBusinessUnit,
  createTeam,
  createUser,
  setUserPassword,
  updateBusinessUnit,
  updateOrganization,
  updateTeam,
  updateUser,
} from '../../../api/client';
import { useToast } from '../../ToastProvider';

export type EntityDrawerState =
  | { kind: 'edit-org'; org: OrgNode }
  | { kind: 'bu'; defaultOrgId: string }
  | { kind: 'edit-bu'; bu: BusinessUnitNode }
  | { kind: 'team'; defaultOrgId: string; defaultBuId?: string }
  | { kind: 'edit-team'; team: TeamNode }
  | { kind: 'user'; defaultOrgId: string; defaultBuId?: string; defaultTeamId?: string }
  | { kind: 'edit-user'; user: UserNode }
  | null;

export function isLocalIdpProvider(provider: IdpProvider | undefined): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

/** The values of the create and edit drawer, and saving them. One form serves the organization, units, teams and people. */
export function useEntityForm({
  state,
  organizations,
  actorRole,
  capabilities,
  isOrgAdmin,
  onClose,
  onSaved,
}: {
  state: EntityDrawerState;
  organizations: OrgNode[];
  actorRole: UserRole | null;
  capabilities: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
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

  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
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
    setResetPanelOpen(false);
    setResetPassword('');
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

  return {
    orgId,
    setOrgId,
    buId,
    setBuId,
    teamId,
    setTeamId,
    name,
    setName,
    slugId,
    setSlugId,
    costCenter,
    setCostCenter,
    email,
    setEmail,
    role,
    setRole,
    status,
    setStatus,
    entityStatus,
    setEntityStatus,
    idpProvider,
    setIdpProvider,
    initialPassword,
    setInitialPassword,
    resetPanelOpen,
    setResetPanelOpen,
    resetPassword,
    setResetPassword,
    savingPassword,
    resetPasswordError,
    setResetPasswordError,
    userHasLocalPassword,
    monthlyUsdLimit,
    setMonthlyUsdLimit,
    dailyUsdLimit,
    setDailyUsdLimit,
    expiresAtDate,
    setExpiresAtDate,
    saving,
    error,
    canAssignOrgAdmin,
    availableUnits,
    availableTeams,
    isEditMode,
    isEditingSyncedUser,
    isRoleDirectoryManaged,
    canResetLocalPassword,
    handleSubmit,
    handleSaveResetPassword,
    organizations,
  };
}

export type EntityForm = ReturnType<typeof useEntityForm>;
