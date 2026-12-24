import type { AuthMode, IdpProvider, IdpSourceConfig, UnmappedUserPolicy, UserRole } from '@agy/shared';
import { isLocalProvider } from '../../access/signInData';

export type WizardStep = 1 | 2 | 3 | 4 | 5;

export const WIZARD_STEPS: ReadonlyArray<{ step: WizardStep; label: string }> = [
  { step: 1, label: 'Source' },
  { step: 2, label: 'Connection' },
  { step: 3, label: 'Test' },
  { step: 4, label: 'Groups and rules' },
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
  name: 'Google Cloud Identity',
  isPrimary: true,
  priority: '10',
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
  allowLocalSelfRegistration: false,
  allowedDomains: '',
  unmappedUserPolicy: 'deny' as UnmappedUserPolicy,
  defaultTeamId: '',
  syncInterval: '15',
  autoOffboard: true,
};
export type WizardForm = typeof EMPTY_FORM;

const DEFAULT_NAMES: Record<IdpProvider, string> = {
  gcp_cloud_identity: 'Google Cloud Identity',
  entra_id: 'Microsoft Entra ID',
  generic_oidc: 'Company sign-in',
  saml_sso: 'SAML sign-in',
  standalone_local: 'Local accounts',
  self_serve: 'Local accounts',
};

export const defaultSourceName = (provider: IdpProvider, second: boolean): string =>
  second ? `${DEFAULT_NAMES[provider]} (second)` : DEFAULT_NAMES[provider];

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

/** The fields that decide whether a connection works. A test is only valid for the values it was run with. */
export function connectionOf(f: WizardForm) {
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
    allowLocalSelfRegistration: f.allowLocalSelfRegistration,
    allowedDomains: parseDomains(f.allowedDomains).domains,
  };
}

/** What happens to people without a rule, and how often everyone is synced. */
export function policyOf(f: WizardForm) {
  return {
    unmappedUserPolicy: f.unmappedUserPolicy,
    defaultTeamId: f.defaultTeamId || null,
    syncIntervalMinutes: clampInterval(f.syncInterval),
    autoOffboardEnabled: f.autoOffboard,
  };
}

export function formOfSource(source: IdpSourceConfig, fallbackTeamId: string): WizardForm {
  return {
    provider: isLocalProvider(source.provider) ? 'standalone_local' : source.provider,
    name: source.name,
    isPrimary: source.isPrimary,
    priority: String(source.priority),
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
): { blocked: boolean; warning: string | null } {
  if (!authMode || authMode === 'dev_open') {
    return { blocked: false, warning: null };
  }
  if (authMode === 'gcp_identity') {
    if (providerId === 'gcp_cloud_identity') return { blocked: false, warning: null };
    if (isLocalProvider(providerId)) {
      return {
        blocked: true,
        warning:
          'Google sign-in protects this site, so local password accounts are turned off.',
      };
    }
    if (!isPrimarySelection) {
      return {
        blocked: false,
        warning:
          'Works next to Google sign-in, for directory sync and linked accounts.',
      };
    }
    return {
      blocked: true,
      warning:
        'Google sign-in is the primary source of this site. Add this one as a second source.',
    };
  }
  if (authMode === 'oidc_sso') {
    if (isLocalProvider(providerId)) {
      return {
        blocked: true,
        warning:
          'This site uses single sign-on, so password accounts are turned off.',
      };
    }
    return { blocked: false, warning: null };
  }
  if (authMode === 'local_pilot' || authMode === 'self_serve') {
    if (isLocalProvider(providerId)) return { blocked: false, warning: null };
    return {
      blocked: false,
      warning:
        'People sign in with passwords today. Connect and test this source now, and switch when you are ready.',
    };
  }
  return { blocked: false, warning: null };
}
