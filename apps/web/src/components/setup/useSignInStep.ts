import { useState } from 'react';
import type {
  AuthMode,
  DeploymentProfile,
  DiscoveredIdpGroup,
  IdpProvider,
  IdpRoleManagementMode,
  OnboardingStatusResponse,
  OnboardingTestIdpResponse,
} from '@agy/shared';
import { saveOnboardingIdp, testOnboardingIdp } from '../../api/client';
import { problemText } from './problemText';
import { getIdpIncompatibilityReason, type ExtendedSaveIdpInput } from './types';

const DEFAULT_SCOPES = 'openid email profile';

export interface SignInForm {
  deploymentProfile: DeploymentProfile;
  activeProvider: IdpProvider;
  gcpDomain: string;
  gcpCustomerId: string;
  gcpClientId: string;
  entraTenantId: string;
  entraClientId: string;
  entraIssuerUrl: string;
  oidcIssuerUrl: string;
  oidcClientId: string;
  oidcGroupsClaim: string;
  oidcScopes: string;
  oidcAcrValues: string;
  oidcCitizenIdClaim: string;
  allowLocalSelfRegistration: boolean;
  syncIntervalMinutes: string;
  autoOffboardEnabled: boolean;
}

const START: SignInForm = {
  deploymentProfile: 'enterprise',
  activeProvider: 'gcp_cloud_identity',
  gcpDomain: '',
  gcpCustomerId: '',
  gcpClientId: '',
  entraTenantId: '',
  entraClientId: '',
  entraIssuerUrl: '',
  oidcIssuerUrl: '',
  oidcClientId: '',
  oidcGroupsClaim: 'groups',
  oidcScopes: DEFAULT_SCOPES,
  oidcAcrValues: '',
  oidcCitizenIdClaim: '',
  allowLocalSelfRegistration: false,
  syncIntervalMinutes: '15',
  autoOffboardEnabled: true,
};

/** The citizen fields as the server wants them, also sent again when setup is finished. */
export function oidcClaims(form: SignInForm) {
  return {
    oidcScopes: form.oidcScopes.trim() || DEFAULT_SCOPES,
    oidcAcrValues: form.oidcAcrValues.trim(),
    oidcCitizenIdClaim: form.oidcCitizenIdClaim.trim(),
  };
}

export function useSignInStep({
  authMode,
  setProblem,
  onGroupsFound,
}: {
  authMode: AuthMode | undefined;
  setProblem: (message: string | null) => void;
  onGroupsFound: (groups: DiscoveredIdpGroup[]) => void;
}) {
  const [form, setForm] = useState<SignInForm>(START);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<OnboardingTestIdpResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const change = (patch: Partial<SignInForm>) => setForm((prev) => ({ ...prev, ...patch }));

  function load(res: OnboardingStatusResponse) {
    const idp = res.idpConfig;
    if (idp) {
      change({
        activeProvider: idp.activeProvider,
        gcpDomain: idp.gcpDomain ?? '',
        gcpCustomerId: idp.gcpCustomerId ?? '',
        gcpClientId: idp.gcpClientId ?? '',
        entraTenantId: idp.entraTenantId ?? '',
        entraClientId: idp.entraClientId ?? '',
        entraIssuerUrl: idp.entraIssuerUrl ?? '',
        oidcIssuerUrl: idp.oidcIssuerUrl ?? '',
        oidcClientId: idp.oidcClientId ?? '',
        oidcGroupsClaim: idp.oidcGroupsClaim || START.oidcGroupsClaim,
        oidcScopes: idp.oidcScopes || DEFAULT_SCOPES,
        oidcAcrValues: idp.oidcAcrValues ?? '',
        oidcCitizenIdClaim: idp.oidcCitizenIdClaim ?? '',
        allowLocalSelfRegistration: Boolean(idp.allowLocalSelfRegistration),
        syncIntervalMinutes: String(idp.syncIntervalMinutes ?? 15),
        autoOffboardEnabled: idp.autoOffboardEnabled,
      });
    }
    if (res.opsSettings) {
      change({
        deploymentProfile: res.opsSettings.deploymentProfile ?? res.capabilities?.deploymentProfile ?? 'enterprise',
      });
    }
  }

  function applyCitizenPreset() {
    change({
      deploymentProfile: 'government_citizen',
      oidcScopes: 'openid pid given_name family_name email',
      oidcCitizenIdClaim: 'pid',
      ...(getIdpIncompatibilityReason(authMode, 'generic_oidc') ? {} : { activeProvider: 'generic_oidc' }),
    });
    setTestResult(null);
  }

  function chooseProvider(activeProvider: IdpProvider) {
    change({ activeProvider });
    setTestResult(null);
  }

  async function test() {
    setProblem(null);
    setTesting(true);
    setTestResult(null);
    const provider = form.activeProvider;
    const filled = (value: string) => value.trim() || undefined;
    try {
      const res = await testOnboardingIdp({
        provider,
        ...(provider === 'entra_id'
          ? {
              entraTenantId: filled(form.entraTenantId),
              entraClientId: filled(form.entraClientId),
              entraIssuerUrl: filled(form.entraIssuerUrl),
            }
          : {}),
        ...(provider === 'gcp_cloud_identity'
          ? {
              gcpDomain: filled(form.gcpDomain),
              gcpCustomerId: filled(form.gcpCustomerId),
              gcpClientId: filled(form.gcpClientId),
            }
          : {}),
        ...(provider === 'generic_oidc'
          ? { oidcIssuerUrl: filled(form.oidcIssuerUrl), oidcClientId: filled(form.oidcClientId) }
          : {}),
      });
      setTestResult(res);
      if (Array.isArray(res.discoveredGroups)) onGroupsFound(res.discoveredGroups);
    } catch (err) {
      setTestResult({
        ok: false,
        provider,
        message: problemText(err, 'The connection could not be tested.'),
        discoveredGroups: [],
      });
    } finally {
      setTesting(false);
    }
  }

  /** Returns the finished steps, or null when it was not saved. */
  async function save(roleManagementMode: IdpRoleManagementMode): Promise<Record<string, boolean> | null> {
    setProblem(null);
    const reason = getIdpIncompatibilityReason(authMode, form.activeProvider);
    if (reason) {
      setProblem(reason);
      return null;
    }
    setSaving(true);
    try {
      const payload: ExtendedSaveIdpInput = {
        activeProvider: form.activeProvider,
        deploymentProfile: form.deploymentProfile,
        entraTenantId: form.entraTenantId.trim(),
        entraClientId: form.entraClientId.trim(),
        entraIssuerUrl: form.entraIssuerUrl.trim(),
        gcpClientId: form.gcpClientId.trim(),
        gcpDomain: form.gcpDomain.trim(),
        gcpCustomerId: form.gcpCustomerId.trim(),
        oidcIssuerUrl: form.oidcIssuerUrl.trim(),
        oidcClientId: form.oidcClientId.trim(),
        oidcGroupsClaim: form.oidcGroupsClaim.trim() || START.oidcGroupsClaim,
        ...oidcClaims(form),
        allowLocalSelfRegistration: form.allowLocalSelfRegistration,
        roleManagementMode,
        syncIntervalMinutes: Math.max(5, Math.min(1440, Math.round(Number(form.syncIntervalMinutes) || 15))),
        autoOffboardEnabled: form.autoOffboardEnabled,
      };
      return (await saveOnboardingIdp(payload)).onboardingState.stepsCompleted;
    } catch (err) {
      setProblem(problemText(err, 'Could not save sign-in settings.'));
      return null;
    } finally {
      setSaving(false);
    }
  }

  return { form, change, load, applyCitizenPreset, chooseProvider, testing, testResult, test, saving, save };
}

export type SignInStep = ReturnType<typeof useSignInStep>;
