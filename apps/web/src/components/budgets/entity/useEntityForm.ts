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
  UserTeamMembership,
} from '@agy/shared';
import {
  addUserMembership,
  createBusinessUnit,
  createOrganization,
  createTeam,
  createUser,
  removeUserMembership,
  resetUserMfa,
  revokeUser,
  setUserPassword,
  updateBusinessUnit,
  updateOrganization,
  updateTeam,
  updateUser,
} from '../../../api/client';
import { useToast } from '../../ToastProvider';

export type EntityDrawerState =
  | { kind: 'org' }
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

/** Resolves whether Platform email/password auth is currently allowed from `OpsCapabilities`. */
export function isLocalAuthEnabledFromCapabilities(
  capabilities: OpsCapabilities | null | undefined,
): boolean {
  if (!capabilities) return true;
  if (typeof capabilities.localAuthEnabled === 'boolean') return capabilities.localAuthEnabled;
  if (capabilities.authPosture === 'idp_only' || capabilities.authPosture === 'iap_enforced') {
    return false;
  }
  if (capabilities.bootstrapAdminRetired === true) return false;
  if (capabilities.authMode === 'gcp_identity') return false;
  return true;
}

/** Picks the best default IdP provider when adding a new user, never picking local when disabled. */
export function resolveDefaultUserIdpProvider(
  capabilities: OpsCapabilities | null | undefined,
  localAuthEnabled: boolean,
): IdpProvider {
  if (capabilities?.activeIdpProvider && !isLocalIdpProvider(capabilities.activeIdpProvider)) {
    return capabilities.activeIdpProvider;
  }
  if (!localAuthEnabled) {
    const firstSso = capabilities?.enabledSsoSources?.find((s) => !isLocalIdpProvider(s.provider));
    if (firstSso) return firstSso.provider;
    const firstOidc = capabilities?.enabledOidcSources?.find((s) => !isLocalIdpProvider(s.provider));
    if (firstOidc) return firstOidc.provider;
    return 'gcp_cloud_identity';
  }
  return 'standalone_local';
}

function buildInitialSecondaryMemberships(
  user: UserNode,
  organizations: OrgNode[],
): UserTeamMembership[] {
  const teamMetaById = new Map<string, { teamName: string; buName: string; buId: string; orgId: string }>();
  for (const org of organizations) {
    for (const bu of org.businessUnits) {
      for (const tm of bu.teams) {
        teamMetaById.set(tm.teamId, {
          teamName: tm.name,
          buName: bu.name,
          buId: bu.buId,
          orgId: org.orgId,
        });
      }
    }
  }

  if (Array.isArray(user.memberships) && user.memberships.length > 0) {
    return user.memberships
      .filter((m) => m.membershipType === 'secondary' && m.teamId !== user.teamId)
      .map((m) => {
        const meta = teamMetaById.get(m.teamId);
        return {
          ...m,
          teamName: m.teamName ?? meta?.teamName ?? m.teamId,
          buName: m.buName ?? meta?.buName ?? m.buId,
        };
      });
  }

  if (Array.isArray(user.secondaryTeamIds) && user.secondaryTeamIds.length > 0) {
    return user.secondaryTeamIds
      .filter((tid) => tid && tid !== user.teamId)
      .map((tid) => {
        const meta = teamMetaById.get(tid);
        return {
          membershipId: `secondary:${user.userId}:${tid}`,
          userId: user.userId,
          orgId: meta?.orgId ?? user.orgId,
          buId: meta?.buId ?? user.buId,
          teamId: tid,
          teamName: meta?.teamName ?? tid,
          buName: meta?.buName ?? '',
          membershipType: 'secondary' as const,
          scopeRole: null,
          source: 'manual' as const,
          createdAt: user.updatedAt,
          updatedAt: user.updatedAt,
        };
      });
  }

  return [];
}

/** The values of the create and edit drawer, and saving them. One form serves the organization, units, teams and people. */
export function useEntityForm({
  state,
  organizations,
  actorRole,
  capabilities,
  isOrgAdmin,
  omitBudgetCaps = false,
  onClose,
  onSaved,
}: {
  state: EntityDrawerState;
  organizations: OrgNode[];
  actorRole: UserRole | null;
  capabilities: OpsCapabilities | null;
  isOrgAdmin?: boolean;
  /** When true, omits starting dollar caps so creation stays strictly structural or inherits allowance defaults. */
  omitBudgetCaps?: boolean;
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
  const localAuthEnabled = isLocalAuthEnabledFromCapabilities(capabilities);

  const [orgId, setOrgId] = useState(() =>
    state?.kind === 'edit-org'
      ? state.org.orgId
      : state?.kind === 'edit-bu'
        ? state.bu.orgId
        : state?.kind === 'edit-team'
          ? state.team.orgId
          : state?.kind === 'edit-user'
            ? state.user.orgId
            : '',
  );
  const [buId, setBuId] = useState(() =>
    state?.kind === 'edit-bu'
      ? state.bu.buId
      : state?.kind === 'edit-team'
        ? state.team.buId
        : state?.kind === 'edit-user'
          ? state.user.buId
          : '',
  );
  const [teamId, setTeamId] = useState(() =>
    state?.kind === 'edit-team'
      ? state.team.teamId
      : state?.kind === 'edit-user'
        ? state.user.teamId
        : '',
  );
  const [name, setName] = useState(() =>
    state?.kind === 'edit-org'
      ? state.org.name
      : state?.kind === 'edit-bu'
        ? state.bu.name
        : state?.kind === 'edit-team'
          ? state.team.name
          : state?.kind === 'edit-user'
            ? state.user.displayName
            : '',
  );
  const [slugId, setSlugId] = useState('');
  const [costCenter, setCostCenter] = useState('');
  const [email, setEmail] = useState(() => (state?.kind === 'edit-user' ? state.user.email : ''));
  const [role, setRole] = useState<UserRole>(() =>
    state?.kind === 'edit-user' ? state.user.role : 'developer',
  );
  const [status, setStatus] = useState<UserStatus>(() =>
    state?.kind === 'edit-user' ? state.user.userStatus : 'active',
  );
  const [entityStatus, setEntityStatus] = useState<'active' | 'inactive'>('active');
  const [idpProvider, setIdpProvider] = useState<IdpProvider>('standalone_local');
  const [initialPassword, setInitialPassword] = useState('');
  const [initialMustChangePassword, setInitialMustChangePassword] = useState(true);

  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
  const [resetMustChangePassword, setResetMustChangePassword] = useState(true);
  const [savingPassword, setSavingPassword] = useState(false);
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const [userHasLocalPassword, setUserHasLocalPassword] = useState(false);

  const [userMfaEnabled, setUserMfaEnabled] = useState(false);
  const [resetMfaConfirmOpen, setResetMfaConfirmOpen] = useState(false);
  const [resettingMfa, setResettingMfa] = useState(false);
  const [resetMfaError, setResetMfaError] = useState<string | null>(null);

  const [secondaryMemberships, setSecondaryMemberships] = useState<UserTeamMembership[]>(() =>
    state?.kind === 'edit-user' ? buildInitialSecondaryMemberships(state.user, organizations) : [],
  );
  const [pendingSecondaryTeamId, setPendingSecondaryTeamId] = useState('');
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [membershipError, setMembershipError] = useState<string | null>(null);
  const [offboardingQuick, setOffboardingQuick] = useState(false);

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

  const allActiveTeamsGrouped = useMemo(() => {
    const groups: Array<{
      buId: string;
      buName: string;
      teams: Array<{ teamId: string; name: string; buId: string; buName: string }>;
    }> = [];
    const secondaryIds = new Set(secondaryMemberships.map((m) => m.teamId));
    for (const org of organizations) {
      for (const bu of org.businessUnits) {
        if (!bu.active) continue;
        const eligible = bu.teams
          .filter((tm) => tm.active && tm.teamId !== teamId && !secondaryIds.has(tm.teamId))
          .map((tm) => ({
            teamId: tm.teamId,
            name: tm.name,
            buId: bu.buId,
            buName: bu.name,
          }));
        if (eligible.length > 0) {
          groups.push({ buId: bu.buId, buName: bu.name, teams: eligible });
        }
      }
    }
    return groups;
  }, [organizations, teamId, secondaryMemberships]);

  useEffect(() => {
    if (!state) return;
    setError(null);
    setSlugId('');
    setCostCenter('');
    setDailyUsdLimit('');
    setExpiresAtDate('');
    setInitialPassword('');
    setInitialMustChangePassword(true);
    setResetPanelOpen(false);
    setResetPassword('');
    setResetMustChangePassword(true);
    setResetPasswordError(null);
    setUserHasLocalPassword(false);
    setUserMfaEnabled(false);
    setResetMfaConfirmOpen(false);
    setResetMfaError(null);
    setSecondaryMemberships([]);
    setPendingSecondaryTeamId('');
    setMembershipBusy(false);
    setMembershipError(null);
    setOffboardingQuick(false);

    if (state.kind === 'org') {
      setOrgId('');
      setName('');
      setCostCenter('');
      setEntityStatus('active');
      setMonthlyUsdLimit(omitBudgetCaps ? '' : '25000');
    } else if (state.kind === 'edit-org') {
      setOrgId(state.org.orgId);
      setName(state.org.name);
      setCostCenter(state.org.costCenter ?? '');
      setEntityStatus(state.org.active ? 'active' : 'inactive');
    } else if (state.kind === 'bu') {
      setOrgId(state.defaultOrgId || organizations[0]?.orgId || '');
      setName('');
      setEmail('');
      setEntityStatus('active');
      setMonthlyUsdLimit(omitBudgetCaps ? '' : '5000');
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
      setMonthlyUsdLimit(omitBudgetCaps ? '' : '1500');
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
      setIdpProvider(resolveDefaultUserIdpProvider(capabilities, localAuthEnabled));
      setMonthlyUsdLimit('');
      setDailyUsdLimit('');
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
      setUserMfaEnabled(Boolean(state.user.mfaEnabled));
      setSecondaryMemberships(buildInitialSecondaryMemberships(state.user, organizations));
    }
  }, [state, organizations, capabilities, localAuthEnabled, omitBudgetCaps]);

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
      if (state.kind === 'org') {
        await createOrganization({
          orgId: slugId.trim() || undefined,
          name: name.trim(),
          costCenter: costCenter.trim() || null,
          ...(!omitBudgetCaps && monthlyUsdLimit.trim() !== ''
            ? { monthlyUsdLimit: Number(monthlyUsdLimit) }
            : {}),
        });
        pushToast({
          variant: 'success',
          title: `Added organization "${name.trim()}"`,
          description: omitBudgetCaps
            ? 'Ready for business units and teams. Adjust caps anytime in Budgets.'
            : 'Its monthly budget cap is now active.',
        });
      } else if (state.kind === 'edit-org') {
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
          ...(!omitBudgetCaps && monthlyUsdLimit.trim() !== ''
            ? { monthlyUsdLimit: Number(monthlyUsdLimit) }
            : {}),
        });
        pushToast({
          variant: 'success',
          title: `Added business unit "${name.trim()}"`,
          description: omitBudgetCaps
            ? 'Ready for teams. Set pool limits anytime in Budgets.'
            : 'Its monthly budget cap is now active.',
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
          ...(!omitBudgetCaps && monthlyUsdLimit.trim() !== ''
            ? { monthlyUsdLimit: Number(monthlyUsdLimit) }
            : {}),
          expiresAt: expiresAtDate.trim() ? `${expiresAtDate.trim()}T23:59:59Z` : null,
        });
        pushToast({
          variant: 'success',
          title: `Added team "${name.trim()}"`,
          description: omitBudgetCaps
            ? 'Ready to assign members. Set pool limits anytime in Budgets.'
            : 'Its monthly budget cap is now active.',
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
        const effectiveProvider: IdpProvider =
          !localAuthEnabled && isLocalIdpProvider(idpProvider)
            ? resolveDefaultUserIdpProvider(capabilities, false)
            : idpProvider;
        const allowInitialPassword = localAuthEnabled && isLocalIdpProvider(effectiveProvider);
        const trimmedPassword = allowInitialPassword ? initialPassword.trim() : '';
        if (allowInitialPassword && trimmedPassword.length > 0 && trimmedPassword.length < 10) {
          setError('Password must be at least 10 characters.');
          setSaving(false);
          return;
        }
        const hasCustomMonthly = !omitBudgetCaps && monthlyUsdLimit.trim() !== '';
        const hasCustomDaily = !omitBudgetCaps && dailyUsdLimit.trim() !== '';
        const hasCustomCap = hasCustomMonthly || hasCustomDaily;
        await createUser({
          orgId,
          buId,
          teamId,
          displayName: name.trim(),
          email: email.trim().toLowerCase(),
          role,
          status,
          idpProvider: effectiveProvider,
          ...(allowInitialPassword && trimmedPassword
            ? { password: trimmedPassword, mustChangePassword: initialMustChangePassword }
            : {}),
          ...(hasCustomCap
            ? {
                allowanceSource: 'custom',
                ...(hasCustomMonthly ? { monthlyUsdLimit: Number(monthlyUsdLimit) } : {}),
                ...(hasCustomDaily ? { dailyUsdLimit: Number(dailyUsdLimit) } : {}),
              }
            : { allowanceSource: 'inherited' }),
        });
        pushToast({
          variant: 'success',
          title: `Added ${name.trim()}`,
          description:
            allowInitialPassword && trimmedPassword
              ? hasCustomCap
                ? 'Account, password, and custom allowance are now active.'
                : 'Account and password are active. Follows team or company default allowance.'
              : hasCustomCap
                ? 'Account and custom allowance are now active.'
                : 'Account is active and follows team or company default allowance.',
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
          description:
            status === 'offboarded' && state.user.userStatus !== 'offboarded'
              ? 'Account offboarded. Connected devices, keys, and admin tokens were revoked.'
              : 'Team, role, and account status were saved.',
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

  async function handleAddSecondaryTeam() {
    if (state?.kind !== 'edit-user' || !pendingSecondaryTeamId || membershipBusy) return;
    setMembershipError(null);
    setMembershipBusy(true);
    try {
      const res = await addUserMembership(state.user.userId, {
        teamId: pendingSecondaryTeamId,
        membershipType: 'secondary',
      });
      const updatedSecondaries = res.memberships.filter(
        (m) => m.membershipType === 'secondary' && m.teamId !== teamId,
      );
      setSecondaryMemberships(
        updatedSecondaries.map((m) => {
          const teamMatch = organizations
            .flatMap((o) => o.businessUnits)
            .flatMap((b) => b.teams.map((t) => ({ ...t, buName: b.name })))
            .find((t) => t.teamId === m.teamId);
          return {
            ...m,
            teamName: m.teamName ?? teamMatch?.name ?? m.teamId,
            buName: m.buName ?? teamMatch?.buName ?? m.buId,
          };
        }),
      );
      setPendingSecondaryTeamId('');
      pushToast({
        variant: 'success',
        title: `Added secondary team access for ${state.user.displayName}`,
        description: 'Personal daily and monthly caps remain unified under their primary home team.',
      });
      onSaved();
    } catch (err) {
      setMembershipError(
        err instanceof Error ? err.message : 'Could not add secondary team membership.',
      );
    } finally {
      setMembershipBusy(false);
    }
  }

  async function handleRemoveSecondaryTeam(targetTeamId: string) {
    if (state?.kind !== 'edit-user' || membershipBusy) return;
    setMembershipError(null);
    setMembershipBusy(true);
    try {
      const res = await removeUserMembership(state.user.userId, targetTeamId);
      setSecondaryMemberships(
        res.memberships
          .filter((m) => m.membershipType === 'secondary' && m.teamId !== teamId)
          .map((m) => {
            const teamMatch = organizations
              .flatMap((o) => o.businessUnits)
              .flatMap((b) => b.teams.map((t) => ({ ...t, buName: b.name })))
              .find((t) => t.teamId === m.teamId);
            return {
              ...m,
              teamName: m.teamName ?? teamMatch?.name ?? m.teamId,
              buName: m.buName ?? teamMatch?.buName ?? m.buId,
            };
          }),
      );
      pushToast({
        variant: 'success',
        title: `Removed secondary team for ${state.user.displayName}`,
      });
      onSaved();
    } catch (err) {
      setMembershipError(
        err instanceof Error ? err.message : 'Could not remove secondary team membership.',
      );
    } finally {
      setMembershipBusy(false);
    }
  }

  async function handleQuickOffboardUser() {
    if (state?.kind !== 'edit-user' || offboardingQuick) return;
    setError(null);
    setOffboardingQuick(true);
    try {
      await revokeUser(state.user.userId, {
        offboard: true,
        reason: 'admin_manual_offboard',
      });
      pushToast({
        variant: 'success',
        title: `Offboarded ${state.user.displayName}`,
        description:
          'All connected devices, virtual keys, and admin tokens were revoked immediately.',
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not offboard account. Try again.');
    } finally {
      setOffboardingQuick(false);
    }
  }

  async function handleSaveResetPassword() {
    if (state?.kind !== 'edit-user' || !localAuthEnabled) return;
    const trimmed = resetPassword.trim();
    if (trimmed.length < 10) {
      setResetPasswordError('Password must be at least 10 characters.');
      return;
    }
    setResetPasswordError(null);
    setSavingPassword(true);
    try {
      await setUserPassword(state.user.userId, trimmed, {
        mustChangePassword: resetMustChangePassword,
      });
      setUserHasLocalPassword(true);
      setResetPassword('');
      setResetPanelOpen(false);
      pushToast({
        variant: 'success',
        title: `Password updated for ${state.user.displayName}`,
        description: resetMustChangePassword
          ? 'They will be asked to choose a new password on next sign-in.'
          : 'They can sign in with the new password immediately.',
      });
      onSaved();
    } catch (err) {
      setResetPasswordError(err instanceof Error ? err.message : 'Could not update password.');
    } finally {
      setSavingPassword(false);
    }
  }

  async function handleConfirmResetMfa() {
    if (state?.kind !== 'edit-user' || !canAssignOrgAdmin || resettingMfa) return;
    setResetMfaError(null);
    setResettingMfa(true);
    try {
      await resetUserMfa(state.user.userId);
      setUserMfaEnabled(false);
      setResetMfaConfirmOpen(false);
      pushToast({
        variant: 'success',
        title: `Two-step verification reset for ${state.user.displayName}`,
        description: 'They can sign in without a code and set up 2FA again in Account settings.',
      });
      onSaved();
    } catch (err) {
      setResetMfaError(err instanceof Error ? err.message : 'Could not reset two-step verification.');
    } finally {
      setResettingMfa(false);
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
    localAuthEnabled &&
    state?.kind === 'edit-user' &&
    (isLocalIdpProvider(state.user.idpProvider) || userHasLocalPassword);
  const canResetUserMfa = state?.kind === 'edit-user' && canAssignOrgAdmin && userMfaEnabled;
  const canManageSecondaryMemberships =
    state?.kind === 'edit-user' &&
    (!actorRole || actorRole === 'org_admin' || actorRole === 'bu_admin');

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
    userMfaEnabled,
    canResetUserMfa,
    resetMfaConfirmOpen,
    setResetMfaConfirmOpen,
    resettingMfa,
    resetMfaError,
    setResetMfaError,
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
    offboardingQuick,
    handleQuickOffboardUser,
    localAuthEnabled,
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
