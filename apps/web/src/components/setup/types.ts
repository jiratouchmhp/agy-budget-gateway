import type {
  AuthMode,
  DeploymentProfile,
  IdpProvider,
  OnboardingCompleteInput,
  OnboardingHierarchySummary,
  UserRole,
} from '@agy/shared';
import { KeyRound, Rocket, ShieldCheck, Wallet, type LucideIcon } from 'lucide-react';
import type { OnboardingSaveIdpInput } from '../../api/client';

export type WizardStep = 1 | 2 | 3 | 4;

/** How laptops prove who they are. */
export type LaptopSignIn = 'zero_exposure' | 'mtls' | 'phase1';

export type LaptopApp = 'ide_extension' | 'desktop_installer';

export type SetupTeam = OnboardingHierarchySummary['teams'][number];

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

export const STEPS: ReadonlyArray<{
  step: WizardStep;
  icon: LucideIcon;
  /** In the list of steps. */
  label: string;
  title: string;
  /** What the step decides, in a few words. */
  about: string;
}> = [
  { step: 1, icon: KeyRound, label: 'Sign-in', title: 'Choose sign-in', about: 'Platform sign-in or corporate SSO' },
  { step: 2, icon: Wallet, label: 'Budgets', title: 'Set budgets and teams', about: 'Limits for business units and teams' },
  { step: 3, icon: ShieldCheck, label: 'Roles', title: 'Choose roles and access', about: 'Role assignment and group rules' },
  { step: 4, icon: Rocket, label: 'People', title: 'Add people and finish', about: 'Users and device setup' },
];

export function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function getIdpIncompatibilityReason(
  authMode: AuthMode | undefined,
  providerId: IdpProvider,
  options?: { localAuthEnabled?: boolean; iapProtected?: boolean },
): string | null {
  const iapProtected = Boolean(options?.iapProtected || authMode === 'gcp_identity');
  if (iapProtected) {
    if (providerId === 'gcp_cloud_identity') return null;
    if (providerId === 'standalone_local') {
      return 'Unavailable while Google Cloud IAP protects this console.';
    }
    if (providerId === 'saml_sso') {
      return 'Google Cloud IAP intercepts sign-in requests before SAML 2.0 can start.';
    }
    return 'External OIDC sign-in is unavailable on an IAP-protected deployment.';
  }
  if (
    !authMode ||
    authMode === 'dev_open' ||
    authMode === 'local_pilot' ||
    authMode === 'self_serve'
  ) {
    return null;
  }
  if (authMode === 'oidc_sso') {
    if (providerId === 'standalone_local' && options?.localAuthEnabled === false) {
      return 'Unavailable while platform passwords are disabled.';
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
    return { ok: false, error: `${fieldLabel} cannot be blank. Enter an amount in dollars, or 0.` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${fieldLabel} must be 0 or more.` };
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
