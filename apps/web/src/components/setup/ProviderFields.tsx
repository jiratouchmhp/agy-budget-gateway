import type { ReactNode } from 'react';
import { Callout } from '../ui/Callout';
import { CheckRow, CopyRow, Field, TextField } from './parts';
import type { SignInForm, SignInStep } from './useSignInStep';

/** What each identity provider needs to know. */
export function ProviderFields({
  signIn,
  serviceAccountEmail,
  redirectUri,
  origin,
  allowedDomains,
}: {
  signIn: SignInStep;
  serviceAccountEmail: string | null;
  redirectUri: string;
  origin: string;
  allowedDomains: readonly string[];
}) {
  const { form, change } = signIn;
  const text = (key: keyof SignInForm, id: string, label: string, more: Partial<Parameters<typeof TextField>[0]> = {}) => (
    <TextField id={id} label={label} mono value={String(form[key])} onChange={(value) => change({ [key]: value })} {...more} />
  );
  const syncEvery = (id: string) =>
    text('syncIntervalMinutes', id, 'Check the directory every (minutes)', {
      type: 'number',
      min: 5,
      max: 1440,
      info: 'Between 5 and 1,440 minutes. Groups and leavers are updated this often.',
    });
  const redirect = (info?: ReactNode) => (
    <CopyRow
      label="Redirect address"
      value={redirectUri}
      copyLabel="Copy address"
      copyTestId="btn-copy-redirect-uri"
      testId="onboarding-redirect-uri"
      info={info ?? 'Add this address to the application in your identity provider.'}
    />
  );

  switch (form.activeProvider) {
    case 'gcp_cloud_identity':
      return (
        <>
          <Columns>
            {text('gcpDomain', 'onboarding-gcp-domain', 'Workspace domain', {
              placeholder: 'company.example.com',
              info: 'The main domain of your Google Workspace or Cloud Identity account.',
            })}
            {text('gcpCustomerId', 'onboarding-gcp-customer-id', 'Directory customer ID', {
              placeholder: 'C01234567',
              info: 'In the Google Admin console, under Account, Account settings.',
            })}
            {text('gcpClientId', 'onboarding-gcp-client-id', 'OAuth client ID (optional)', {
              placeholder: '123456789012-abc.apps.googleusercontent.com',
              info: 'Only for sign-in directly in the browser. Not needed when Google protects this console with Identity-Aware Proxy.',
            })}
            {syncEvery('onboarding-sync-interval')}
          </Columns>
          <CopyRow
            label="Service account that reads groups"
            value={serviceAccountEmail}
            shown={serviceAccountEmail ?? 'Known once this runs on Cloud Run'}
            copyLabel="Copy email"
            copyTestId="btn-copy-sa-email"
            testId="onboarding-sa-email"
            info="Give this account the Groups Reader role in the Google Admin console. Without it, groups cannot be found or synced."
          />
        </>
      );
    case 'entra_id':
      return (
        <>
          <Columns>
            {text('entraTenantId', 'onboarding-entra-tenant', 'Tenant ID', { placeholder: '00000000-0000-0000-0000-000000000000' })}
            {text('entraClientId', 'onboarding-entra-client', 'Application client ID', {
              placeholder: '11111111-1111-1111-1111-111111111111',
            })}
            {text('entraIssuerUrl', 'onboarding-entra-issuer', 'Issuer address', {
              type: 'url',
              placeholder: 'https://login.microsoftonline.com/<tenant-id>/v2.0',
            })}
            {syncEvery('onboarding-sync-interval-entra')}
          </Columns>
          {redirect(
            <>
              Add this address to the application in Entra. To sync people, also give it the Microsoft Graph permissions{' '}
              <code>GroupMember.Read.All</code> and <code>User.Read.All</code>.
            </>,
          )}
        </>
      );
    case 'generic_oidc':
      return (
        <>
          <Columns>
            {text('oidcIssuerUrl', 'onboarding-oidc-issuer', 'Issuer address', {
              type: 'url',
              placeholder: 'https://idp.company.example.com/oauth2/default',
              className: 'sm:col-span-2',
            })}
            {text('oidcClientId', 'onboarding-oidc-client-id', 'Client ID', { placeholder: '0oa1bcdef234567890' })}
            {text('oidcGroupsClaim', 'onboarding-oidc-groups-claim', 'Groups claim', {
              placeholder: 'groups',
              info: 'The field of the sign-in token that lists a person’s groups.',
            })}
            {text('oidcScopes', 'onboarding-oidc-scopes', 'Scopes', { placeholder: 'openid email profile' })}
            {text('oidcCitizenIdClaim', 'onboarding-oidc-citizen-claim', 'Citizen ID claim (optional)', {
              placeholder: 'pid',
              info: 'For national digital IDs. One citizen gets one budget, even with several email addresses.',
            })}
            {text('oidcAcrValues', 'onboarding-oidc-acr', 'Assurance level (optional)', {
              placeholder: 'ial2.3',
              className: 'sm:col-span-2',
              info: 'Sent as acr_values, for providers that ask for a minimum identity check.',
            })}
          </Columns>
          {redirect()}
        </>
      );
    case 'saml_sso': {
      const spMetadataUrl = `${origin}/api/v1/auth/saml/metadata/primary`;
      const acsUrl = `${origin}/api/v1/auth/saml/acs`;
      return (
        <div data-testid="onboarding-saml-fields" className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <CopyRow
              label="SP Entity ID / Metadata URL"
              value={spMetadataUrl}
              copyLabel="Copy address"
              copyTestId="btn-copy-onboarding-saml-metadata"
              testId="onboarding-saml-metadata-url"
              info="Enter this as the Audience URI / SP Entity ID in your SAML 2.0 identity provider."
            />
            <CopyRow
              label="Reply URL (ACS)"
              value={acsUrl}
              copyLabel="Copy address"
              copyTestId="btn-copy-onboarding-saml-acs"
              testId="onboarding-saml-acs-url"
              info="Enter this as the Single Sign-On / Assertion Consumer Service URL in your IdP."
            />
          </div>
          <Columns>
            {text('samlEntityId', 'onboarding-saml-entity-id', 'IdP Entity ID', {
              placeholder: 'https://sts.windows.net/<tenant-id>/',
            })}
            {text('samlSsoUrl', 'onboarding-saml-sso-url', 'IdP SSO URL', {
              type: 'url',
              placeholder: 'https://idp.company.example.com/app/saml/sso',
            })}
            {text('samlMetadataUrl', 'onboarding-saml-idp-metadata-url', 'IdP Metadata URL (optional)', {
              type: 'url',
              placeholder: 'https://idp.company.example.com/app/saml/metadata',
              className: 'sm:col-span-2',
            })}
          </Columns>
          <Field
            id="onboarding-saml-certificate-pem"
            label="IdP X.509 signing certificate (PEM)"
            hint="Used to verify signed SAML responses and assertions."
          >
            <textarea
              id="onboarding-saml-certificate-pem"
              data-testid="onboarding-saml-certificate-pem"
              rows={4}
              placeholder={'-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----'}
              value={form.samlCertificatePem}
              onChange={(e) => change({ samlCertificatePem: e.target.value })}
              className="ledger-input font-code"
            />
          </Field>
          <CheckRow
            id="onboarding-saml-allow-idp-initiated"
            checked={form.samlAllowIdpInitiated}
            onChange={(samlAllowIdpInitiated) => change({ samlAllowIdpInitiated })}
            info="Keep off for strict SP-initiated protection unless your IdP requires bookmark launches."
          >
            Allow IdP-initiated SAML assertions
          </CheckRow>
        </div>
      );
    }
    default:
      return (
        <div className="space-y-4">
          <Callout tone="good" testId="onboarding-platform-auth-callout" title="Platform sign-in active">
            <p>
              Platform sign-in active — connect Google Workspace, Entra ID, Okta, or SAML 2.0 anytime
              in Identity &amp; Access with zero redeploy.
            </p>
          </Callout>
          <CheckRow
            id="onboarding-allow-local-reg"
            checked={form.allowLocalSelfRegistration}
            onChange={(allowLocalSelfRegistration) => change({ allowLocalSelfRegistration })}
            info={
              <>
                Keep this off unless you want open self-sign-up. When off, only accounts created by an administrator can sign in.
                {allowedDomains.length ? ` Allowed domains: ${allowedDomains.map((d) => `@${d}`).join(', ')}.` : ''}
              </>
            }
          >
            Developers can create their own account
          </CheckRow>
        </div>
      );
  }
}

function Columns({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">{children}</div>;
}
