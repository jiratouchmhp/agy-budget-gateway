import type { AuthMode, DeploymentProfile, IdpProvider, UserRole } from '@agy/shared';
import type { OnboardingCompleteInput } from '@agy/shared';
import type { OnboardingSaveIdpInput } from '../../api/client';

export type WizardStep = 1 | 2 | 3 | 4;

export interface EditableMappingRow {
  localId: string;
  idpProvider: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  teamId: string;
  assignedRole: UserRole;
  priority: string;
}

export interface EditableBuRow {
  buId: string;
  name: string;
  costCenter: string | null;
  monthlyUsdLimit: string;
}

export interface EditableTeamRow {
  teamId: string;
  buId: string;
  buName: string;
  name: string;
  monthlyUsdLimit: string;
}

export interface PendingNewTeamRow {
  localId: string;
  buId: string;
  buName: string;
  name: string;
  managerEmail: string;
  monthlyUsdLimit: string;
}

export interface EditablePilotUserRow {
  localId: string;
  email: string;
  displayName: string;
  teamId: string;
  role: UserRole;
  monthlyUsdLimit: string;
  dailyUsdLimit: string;
  tempPassword: string;
}

export interface UserBudgetLookup {
  monthlyUsdLimit: number;
  dailyUsdLimit: number | null;
}

export interface ExtendedSaveIdpInput extends OnboardingSaveIdpInput {
  deploymentProfile?: DeploymentProfile;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
}

export interface ExtendedCompleteInput extends OnboardingCompleteInput {
  deploymentProfile?: DeploymentProfile;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
}

export const STEP_META: Array<{
  step: WizardStep;
  title: string;
  shortLabel: string;
  whyItMatters: string;
}> = [
  {
    step: 1,
    title: 'Connect sign-in',
    shortLabel: 'Sign-in',
    whyItMatters:
      'Choose how people prove who they are so teams and budgets follow real accounts automatically.',
  },
  {
    step: 2,
    title: 'Set budgets and teams',
    shortLabel: 'Budgets',
    whyItMatters:
      'Set monthly spending limits for your organization, business units, and teams before anyone starts calling models.',
  },
  {
    step: 3,
    title: 'Choose roles and access',
    shortLabel: 'Roles',
    whyItMatters:
      'Decide whether admins assign roles here or derive them from your identity provider groups.',
  },
  {
    step: 4,
    title: 'Sync people and finish setup',
    shortLabel: 'Activate',
    whyItMatters:
      'Bring in your team members, pick how laptops connect, and open the console for everyone.',
  },
];

export function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function getIdpIncompatibilityReason(
  authMode: AuthMode | undefined,
  providerId: IdpProvider,
): string | null {
  if (
    !authMode ||
    authMode === 'dev_open' ||
    authMode === 'local_pilot' ||
    authMode === 'self_serve'
  ) {
    return null;
  }
  if (authMode === 'gcp_identity') {
    if (providerId === 'gcp_cloud_identity') return null;
    if (providerId === 'standalone_local') {
      return 'Unavailable while Google Cloud IAP sign-in is active.';
    }
    return 'Requires company OIDC sign-in mode to be enabled on this deployment.';
  }
  if (authMode === 'oidc_sso') {
    if (providerId === 'standalone_local') {
      return 'Unavailable while company OIDC sign-in mode is enforced on this deployment.';
    }
    return null;
  }
  return null;
}

export function parseStrictBudgetCap(
  raw: string,
  fieldLabel: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, error: `${fieldLabel} cannot be blank (enter a dollar amount or 0).` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${fieldLabel} must be a valid non-negative number.` };
  }
  return { ok: true, value: num };
}

export function isExplicitZeroCap(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const num = Number(trimmed);
  return Number.isFinite(num) && num === 0;
}

export function makeLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}
