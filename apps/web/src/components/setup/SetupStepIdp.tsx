import type { AuthMode, IdpLiveTestResponse, IdpProvider, OnboardingTestIdpResponse } from '@agy/shared';
import { Building2, Globe, KeyRound, Landmark, LayoutGrid, Plug, RefreshCw, ShieldCheck, UserRound, Users } from 'lucide-react';
import { formatSyncModeLabel } from '../../utils/format';
import { IdpLiveTestChecklist } from '../identity/IdpLiveTestChecklist';
import { Callout } from '../ui/Callout';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Choices, type Choice } from '../ui/Choices';
import { CheckRow } from './parts';
import { ProviderFields } from './ProviderFields';
import { getIdpIncompatibilityReason, isStandaloneProvider } from './types';
import type { SignInStep } from './useSignInStep';

const PROVIDERS: ReadonlyArray<Pick<Choice<IdpProvider>, 'id' | 'icon' | 'label' | 'detail'>> = [
  { id: 'standalone_local', icon: UserRound, label: 'Platform sign-in', detail: 'Email, password, and 2FA — connect an IdP anytime later' },
  { id: 'gcp_cloud_identity', icon: Building2, label: 'Google Workspace', detail: 'Google accounts and Google Groups' },
  { id: 'entra_id', icon: LayoutGrid, label: 'Microsoft Entra ID', detail: 'Microsoft accounts and security groups' },
  { id: 'generic_oidc', icon: Globe, label: 'Okta or other OIDC', detail: 'Okta, Ping, Keycloak, ThaID, and others' },
  { id: 'saml_sso', icon: ShieldCheck, label: 'SAML 2.0', detail: 'Okta, Entra ID, Ping, or ADFS via SAML' },
];

const CONNECT_TITLE: Partial<Record<IdpProvider, string>> = {
  standalone_local: 'Platform sign-in',
  self_serve: 'Platform sign-in',
  gcp_cloud_identity: 'Connect Google Workspace',
  entra_id: 'Connect Microsoft Entra ID',
  generic_oidc: 'Connect your OIDC provider',
  saml_sso: 'Connect SAML 2.0',
};

export function SetupStepIdp({
  formId,
  authMode,
  localAuthEnabled,
  iapProtected,
  signIn,
  onCitizenPreset,
  serviceAccountEmail,
  redirectUri,
  origin,
  allowedDomains,
  onSave,
}: {
  formId: string;
  authMode: AuthMode | undefined;
  localAuthEnabled?: boolean;
  iapProtected?: boolean;
  signIn: SignInStep;
  onCitizenPreset: () => void;
  serviceAccountEmail: string | null;
  redirectUri: string;
  origin: string;
  allowedDomains: readonly string[];
  onSave: () => void;
}) {
  const { form, change, testing, testResult } = signIn;
  const local = isStandaloneProvider(form.activeProvider);
  const isSaml = form.activeProvider === 'saml_sso';
  const showStartHereBadge = !iapProtected && authMode !== 'gcp_identity' && localAuthEnabled !== false;

  return (
    <form
      id={formId}
      data-testid="onboarding-step-1"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="space-y-[18px]"
    >
      <Card
        icon={Users}
        title="Deployment profile"
        info="A public citizen program authenticates users with a national digital ID, assigns each citizen an individual budget, and disables static API keys. The ThaID preset applies these defaults."
      >
        <div className="space-y-3">
          <Choices
            label="Deployment profile"
            value={form.deploymentProfile}
            onChange={(id) => (id === 'government_citizen' ? onCitizenPreset() : change({ deploymentProfile: id }))}
            options={[
              {
                id: 'enterprise',
                icon: Building2,
                label: 'Enterprise organization',
                detail: 'Budgets for business units, teams, and users',
                testId: 'onboarding-profile-enterprise',
              },
              {
                id: 'government_citizen',
                icon: Landmark,
                label: 'Public citizen program',
                detail: 'National digital ID with individual budgets',
                testId: 'onboarding-profile-gov-citizen',
              },
            ]}
          />
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3.5 py-2.5">
            <p className="text-small text-mid">
              {form.deploymentProfile === 'government_citizen'
                ? 'Public citizen defaults are active with individual budgets and static API keys disabled.'
                : 'Running a national digital ID program? Apply the ThaID citizen defaults in one step.'}
            </p>
            <button
              type="button"
              id="btn-onboarding-thaid-preset"
              data-testid="btn-onboarding-thaid-preset"
              onClick={onCitizenPreset}
              className="ledger-btn-secondary ledger-btn-sm shrink-0"
            >
              {form.deploymentProfile === 'government_citizen' ? 'Re-apply ThaID preset' : 'ThaID preset'}
            </button>
          </div>
        </div>
      </Card>

      <Card
        icon={KeyRound}
        title="Sign-in method"
        info="Start right away with built-in platform sign-in or connect a corporate OIDC or SAML 2.0 identity provider now. You can add providers and switch to SSO-only anytime in Identity and access."
      >
        <Choices
          label="Sign-in method"
          value={local ? 'standalone_local' : form.activeProvider}
          onChange={signIn.chooseProvider}
          options={PROVIDERS.map((p) => ({
            ...p,
            badge: p.id === 'standalone_local' && showStartHereBadge ? 'Start here' : undefined,
            unavailable: getIdpIncompatibilityReason(authMode, p.id, {
              localAuthEnabled,
              iapProtected,
            }),
            unavailableTestId: `onboarding-provider-disabled-${p.id}`,
            testId: `onboarding-provider-${p.id}`,
          }))}
        />
      </Card>

      <Card
        key={local ? 'local' : form.activeProvider}
        icon={local ? ShieldCheck : Plug}
        title={CONNECT_TITLE[form.activeProvider] ?? 'Platform sign-in'}
        info={
          local
            ? 'Manage local accounts under People and connect corporate SSO anytime in Identity and access.'
            : isSaml
              ? 'Validates your SAML Entity ID, SSO endpoint, X.509 certificate, and optional metadata URL without modifying settings.'
              : 'Reads your provider’s public configuration and discovers directory groups without modifying settings.'
        }
      >
        <div className="space-y-4">
          <ProviderFields
            signIn={signIn}
            serviceAccountEmail={serviceAccountEmail}
            redirectUri={redirectUri}
            origin={origin}
            allowedDomains={allowedDomains}
          />
          {!local && !isSaml ? (
            <CheckRow
              id="onboarding-auto-offboard"
              checked={form.autoOffboardEnabled}
              onChange={(autoOffboardEnabled) => change({ autoOffboardEnabled })}
              info="Revokes access and active keys on the next sync when a user is removed from your directory."
            >
              Automatically offboard removed directory users
            </CheckRow>
          ) : null}
          <div className="flex justify-end">
            <button
              type="button"
              id="btn-onboarding-test-idp"
              data-testid="btn-onboarding-test-idp"
              disabled={testing}
              onClick={() => void signIn.test()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={`size-3.5 ${testing ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
              {testing ? 'Testing…' : 'Test connection'}
            </button>
          </div>
          <TestResult testing={testing} result={testResult} onRerun={() => void signIn.test()} />
        </div>
      </Card>
    </form>
  );
}

function TestResult({
  testing,
  result,
  onRerun,
}: {
  testing: boolean;
  result: OnboardingTestIdpResponse | null;
  onRerun: () => void;
}) {
  const checks = result?.checks ?? [];
  if (testing || (result && checks.length > 0)) {
    const full: IdpLiveTestResponse | null =
      result && checks.length > 0
        ? {
            ...result,
            overallStatus: result.overallStatus ?? (result.ok ? 'passed' : 'failed'),
            canApply: result.canApply ?? result.ok,
            testedAt: result.testedAt ?? new Date().toISOString(),
            totalLatencyMs: result.totalLatencyMs ?? 0,
            checks,
            userPreview: result.userPreview ?? null,
          }
        : null;
    return (
      <div data-testid="onboarding-idp-test-result">
        <IdpLiveTestChecklist result={full} loading={testing} onRerun={onRerun} />
      </div>
    );
  }
  if (!result) return null;
  const mode = result.directorySyncMode;
  return (
    <Callout
      tone={result.ok ? 'good' : 'bad'}
      alert={!result.ok}
      testId="onboarding-idp-test-result"
      title={result.ok ? 'Connection verified' : 'Connection check failed'}
      action={
        mode ? (
          <Chip tone={mode === 'directory_api_live' ? 'good' : mode === 'jit_claims_only' ? 'warn' : 'plain'}>
            {formatSyncModeLabel(mode)}
          </Chip>
        ) : null
      }
    >
      <p>{result.message}</p>
      {result.directorySyncMessage ? (
        <p data-testid="onboarding-directory-sync-msg" className="text-mid">
          {result.directorySyncMessage}
        </p>
      ) : null}
    </Callout>
  );
}
