import type {
  AuthMode,
  IdpProvider,
  IdpRoleManagementMode,
  IdpSourceConfig,
  UnmappedUserPolicy,
  UserRole,
} from '@agy/shared';
import { isLocalProvider } from '../../access/signInData';

export type WizardStep = 1 | 2 | 3 | 4 | 5;
export type WizardProviderChoice = IdpProvider | 'okta';

export const WIZARD_STEPS: ReadonlyArray<{ step: WizardStep; label: string }> = [
  { step: 1, label: 'Source' },
  { step: 2, label: 'Connection' },
  { step: 3, label: 'Test' },
  { step: 4, label: 'Roles and sync' },
  { step: 5, label: 'Review' },
];

/** A group rule that is not saved yet. */
export interface StagedRule {
  localId: string;
  existingId: string | null;
  groupId: string;
  groupName: string;
  teamId: string;
  role: UserRole;
  priority: string;
}

export const EMPTY_FORM = {
  provider: 'gcp_cloud_identity' as IdpProvider,
  name: 'Google Workspace',
  isPrimary: true,
  priority: '10',
  roleManagementMode: 'platform_managed' as IdpRoleManagementMode,
  gcpDomain: '',
  gcpCustomerId: '',
  gcpClientId: '',
  entraTenantId: '',
  entraClientId: '',
  entraIssuerUrl: '',
  oidcIssuerUrl: '',
  oidcClientId: '',
  oidcGroupsClaim: 'groups',
  oidcScopes: 'openid email profile',
  oidcAcrValues: '',
  oidcCitizenIdClaim: '',
  samlEntityId: '',
  samlSsoUrl: '',
  samlCertificatePem: '',
  samlMetadataUrl: '',
  samlAllowIdpInitiated: false,
  clientSecretRef: '',
  allowLocalSelfRegistration: false,
  allowedDomains: '',
  unmappedUserPolicy: 'deny' as UnmappedUserPolicy,
  defaultTeamId: '',
  syncInterval: '15',
  autoOffboard: true,
};
export type WizardForm = typeof EMPTY_FORM;

const DEFAULT_NAMES: Record<WizardProviderChoice, string> = {
  gcp_cloud_identity: 'Google Workspace',
  entra_id: 'Microsoft Entra ID',
  okta: 'Okta',
  generic_oidc: 'OpenID Connect (OIDC)',
  saml_sso: 'SAML 2.0 SSO',
  standalone_local: 'Local accounts',
  self_serve: 'Local accounts',
};

export const defaultSourceName = (choice: WizardProviderChoice, second: boolean): string =>
  second ? `${DEFAULT_NAMES[choice]} (secondary)` : DEFAULT_NAMES[choice];

export const entraIssuerFor = (tenantId: string): string =>
  tenantId.trim() ? `https://login.microsoftonline.com/${encodeURIComponent(tenantId.trim())}/v2.0` : '';

export const clampPriority = (raw: string): number => Math.max(1, Math.min(1000, Math.round(Number(raw) || 100)));
export const clampInterval = (raw: string): number => Math.max(5, Math.min(1440, Math.round(Number(raw) || 15)));

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function parseDomains(raw: string): { domains: string[]; invalid: string[] } {
  const all = raw
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase().replace(/^@+/, ''))
    .filter(Boolean);
  const ok = (d: string) => d.length >= 3 && d.length <= 128 && DOMAIN.test(d);
  const unique = [...new Set(all)];
  return { domains: unique.filter(ok), invalid: unique.filter((d) => !ok(d)) };
}

/**
 * Resolves initial wizard defaults when adding a new source.
 * Crucially fixes Day-0 graduation: when only `standalone_local` exists (or no external IdP exists),
 * defaults to an external IdP with `isPrimary: true` and `priority: '10'` instead of `standalone_local` + secondary.
 */
export function resolveNewWizardSourceDefaults({
  existingSources,
  defaultTeamId,
}: {
  authMode?: AuthMode;
  existingSources: readonly IdpSourceConfig[];
  defaultTeamId: string;
}): WizardForm {
  const externalSources = existingSources.filter((s) => !isLocalProvider(s.provider));
  const isFirstExternal = externalSources.length === 0;

  let provider: IdpProvider;
  if (isFirstExternal) {
    provider = 'gcp_cloud_identity';
  } else if (!externalSources.some((s) => s.provider === 'gcp_cloud_identity')) {
    provider = 'gcp_cloud_identity';
  } else if (!externalSources.some((s) => s.provider === 'entra_id')) {
    provider = 'entra_id';
  } else {
    provider = 'generic_oidc';
  }

  const maxPriority = existingSources.reduce((max, s) => Math.max(max, s.priority), 10);
  return {
    ...EMPTY_FORM,
    provider,
    name: defaultSourceName(provider, !isFirstExternal),
    isPrimary: isFirstExternal,
    priority: isFirstExternal ? '10' : String(Math.min(1000, maxPriority + 10)),
    roleManagementMode: 'platform_managed',
    defaultTeamId,
  };
}

/** The fields that decide whether a connection works. A test is only valid for the values it was run with. */
export function connectionOf(f: WizardForm) {
  const isSaml = f.provider === 'saml_sso';
  const isExternal = !isLocalProvider(f.provider);
  return {
    gcpDomain: f.gcpDomain.trim(),
    gcpCustomerId: f.gcpCustomerId.trim(),
    gcpClientId: f.gcpClientId.trim(),
    entraTenantId: f.entraTenantId.trim(),
    entraClientId: f.entraClientId.trim(),
    entraIssuerUrl: f.entraIssuerUrl.trim(),
    oidcIssuerUrl: f.oidcIssuerUrl.trim(),
    oidcClientId: f.oidcClientId.trim(),
    oidcGroupsClaim: f.oidcGroupsClaim.trim() || 'groups',
    oidcScopes: f.oidcScopes.trim() || 'openid email profile',
    oidcAcrValues: f.oidcAcrValues.trim(),
    oidcCitizenIdClaim: f.oidcCitizenIdClaim.trim(),
    ...(isSaml
      ? {
          samlEntityId: f.samlEntityId.trim() || null,
          samlSsoUrl: f.samlSsoUrl.trim() || null,
          samlCertificatePem: f.samlCertificatePem.trim() || null,
          samlMetadataUrl: f.samlMetadataUrl.trim() || null,
          samlAllowIdpInitiated: f.samlAllowIdpInitiated,
        }
      : {}),
    ...(isExternal && !isSaml ? { clientSecretRef: f.clientSecretRef.trim() || null } : {}),
    allowLocalSelfRegistration: f.allowLocalSelfRegistration,
    allowedDomains: parseDomains(f.allowedDomains).domains,
  };
}

/** What happens to people without a rule, how roles are assigned, and how often everyone is synced. */
export function policyOf(f: WizardForm) {
  const effectiveUnmappedPolicy: UnmappedUserPolicy =
    !isLocalProvider(f.provider) && f.roleManagementMode === 'platform_managed'
      ? 'jit_default_team'
      : f.unmappedUserPolicy;
  return {
    roleManagementMode: f.roleManagementMode,
    unmappedUserPolicy: effectiveUnmappedPolicy,
    defaultTeamId: f.defaultTeamId || null,
    syncIntervalMinutes: clampInterval(f.syncInterval),
    autoOffboardEnabled: f.autoOffboard,
  };
}

export function isOktaSourceLike(source: Pick<IdpSourceConfig, 'provider' | 'name' | 'oidcIssuerUrl'>): boolean {
  if (source.provider !== 'generic_oidc') return false;
  return /\bokta\b/i.test(source.name) || /okta(?:preview)?\.com/i.test(source.oidcIssuerUrl ?? '');
}

export function formOfSource(source: IdpSourceConfig, fallbackTeamId: string): WizardForm {
  return {
    provider: isLocalProvider(source.provider) ? 'standalone_local' : source.provider,
    name: source.name,
    isPrimary: source.isPrimary,
    priority: String(source.priority),
    roleManagementMode: source.roleManagementMode ?? 'platform_managed',
    gcpDomain: source.gcpDomain ?? '',
    gcpCustomerId: source.gcpCustomerId ?? '',
    gcpClientId: source.gcpClientId ?? '',
    entraTenantId: source.entraTenantId ?? '',
    entraClientId: source.entraClientId ?? '',
    entraIssuerUrl: source.entraIssuerUrl || entraIssuerFor(source.entraTenantId ?? ''),
    oidcIssuerUrl: source.oidcIssuerUrl ?? '',
    oidcClientId: source.oidcClientId ?? '',
    oidcGroupsClaim: source.oidcGroupsClaim || 'groups',
    oidcScopes: source.oidcScopes || 'openid email profile',
    oidcAcrValues: source.oidcAcrValues ?? '',
    oidcCitizenIdClaim: source.oidcCitizenIdClaim ?? '',
    samlEntityId: source.samlEntityId ?? '',
    samlSsoUrl: source.samlSsoUrl ?? '',
    samlCertificatePem: source.samlCertificatePem ?? source.samlCertPem ?? '',
    samlMetadataUrl: source.samlMetadataUrl ?? '',
    samlAllowIdpInitiated: Boolean(source.samlAllowIdpInitiated),
    clientSecretRef: source.clientSecretRef ?? '',
    allowLocalSelfRegistration: Boolean(source.allowLocalSelfRegistration),
    allowedDomains: (source.allowedDomains ?? []).join(', '),
    unmappedUserPolicy: source.unmappedUserPolicy ?? 'deny',
    defaultTeamId: source.defaultTeamId ?? fallbackTeamId,
    syncInterval: String(source.syncIntervalMinutes ?? 15),
    autoOffboard: Boolean(source.autoOffboardEnabled),
  };
}

/** Whether this site can use a provider, and what to know about it. */
export function getProviderCompatibility(
  authMode: AuthMode | undefined,
  providerId: IdpProvider,
  isPrimarySelection: boolean,
  options?: { iapProtected?: boolean; localAuthEnabled?: boolean },
): { blocked: boolean; warning: string | null } {
  const iapProtected = Boolean(options?.iapProtected || authMode === 'gcp_identity');
  const localDisabled = options?.localAuthEnabled === false;

  if (localDisabled && isLocalProvider(providerId)) {
    return {
      blocked: true,
      warning: 'Platform password sign-in is disabled. Re-enable platform sign-in in Sign-in posture to add local accounts.',
    };
  }

  if (iapProtected) {
    if (providerId === 'gcp_cloud_identity') return { blocked: false, warning: null };
    if (isLocalProvider(providerId)) {
      return {
        blocked: true,
        warning: 'Google Cloud IAP protects this console, so local password accounts are disabled.',
      };
    }
    if (providerId === 'saml_sso') {
      return {
        blocked: true,
        warning: 'Google Cloud IAP intercepts sign-in requests before SAML 2.0 can start.',
      };
    }
    if (!isPrimarySelection) {
      return {
        blocked: false,
        warning: 'Runs alongside Google Cloud IAP for directory sync and linked accounts.',
      };
    }
    return {
      blocked: true,
      warning: 'Google Cloud IAP is the primary provider for this console. Add this provider as a secondary source.',
    };
  }

  if (!authMode || authMode === 'dev_open') {
    return { blocked: false, warning: null };
  }

  if (authMode === 'oidc_sso') {
    if (isLocalProvider(providerId)) {
      return {
        blocked: true,
        warning: 'This console enforces single sign-on (SSO), so local password accounts are disabled.',
      };
    }
    return { blocked: false, warning: null };
  }

  if (authMode === 'local_pilot' || authMode === 'self_serve') {
    if (isLocalProvider(providerId)) return { blocked: false, warning: null };
    return {
      blocked: false,
      warning: 'Runs alongside platform sign-in in hybrid mode until you switch to SSO-only.',
    };
  }

  return { blocked: false, warning: null };
}
