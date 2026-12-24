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
  standalone_local: 'Platform sign-in (Day-0 default)',
  self_serve: 'Platform sign-in (Day-0 default)',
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
        title="Who uses this console"
        info="A citizen program signs people in with a national digital ID, gives each citizen one budget, and never allows personal keys. The ThaID preset fills in those settings."
        action={
          <button
            type="button"
            id="btn-onboarding-thaid-preset"
            data-testid="btn-onboarding-thaid-preset"
            onClick={onCitizenPreset}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            ThaID preset
          </button>
        }
      >
        <Choices
          label="Who uses this console"
          value={form.deploymentProfile}
          onChange={(id) => (id === 'government_citizen' ? onCitizenPreset() : change({ deploymentProfile: id }))}
          options={[
            {
              id: 'enterprise',
              icon: Building2,
              label: 'A company',
              detail: 'Budgets for units, teams and people',
              testId: 'onboarding-profile-enterprise',
            },
            {
              id: 'government_citizen',
              icon: Landmark,
              label: 'A citizen program',
              detail: 'National digital ID, one budget each',
              testId: 'onboarding-profile-gov-citizen',
            },
          ]}
        />
      </Card>

      <Card
        icon={KeyRound}
        title="How people sign in"
        info="Start right away with built-in Platform sign-in or connect a corporate OIDC or SAML 2.0 identity provider now. You can add providers and switch to IdP-Only anytime in Identity & Access."
      >
        <Choices
          label="How people sign in"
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
            ? 'You can manage local accounts under People and connect corporate SSO anytime in Identity & Access.'
            : isSaml
              ? 'The test validates your SAML Entity ID, SSO endpoint, X.509 certificate, and optional metadata URL. It changes nothing.'
              : 'The test reads your provider’s public settings and looks for groups. It changes nothing.'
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
              info="When someone is no longer in your directory, their access and keys are turned off at the next sync."
            >
              Turn off access when someone leaves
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
      title={result.ok ? 'The connection works' : 'The connection does not work'}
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
