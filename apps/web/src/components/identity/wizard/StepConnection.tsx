import type { ReactNode } from 'react';
import { Sparkles } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { CopyChip, useCopy } from '../../access/controls';
import { CheckField, Field } from '../../access/fields';
import { Chip } from '../../ui/Chip';
import type { IdpWizard } from './useIdpWizard';

const Code = ({ children }: { children: ReactNode }) => <code className="font-code text-caption text-ink">{children}</code>;

function guideFor(wizard: IdpWizard): ReactNode[] {
  if (wizard.oktaPreset && wizard.form.provider === 'generic_oidc') {
    return [
      <>
        In Okta Admin, create an <b>OIDC Web Application</b> with <b>Authorization Code</b> and add the redirect address below.
      </>,
      <>
        Copy your authorization server issuer (e.g. <Code>https://company.okta.com/oauth2/default</Code>) and Client ID.
      </>,
      <>
        For confidential clients, store the Okta client secret in Secret Manager and paste its resource name below — zero redeploy required.
      </>,
    ];
  }
  switch (wizard.form.provider) {
    case 'gcp_cloud_identity':
      return [
        <>
          Find the <b>customer ID</b> in the Google Admin console, under Account, Account settings.
        </>,
        <>
          Give the service account below the admin role <b>Groups Reader</b>. It reads groups and notices when people leave.
        </>,
        <>Without Google IAP in front of this site, add the redirect address to your OAuth client.</>,
      ];
    case 'entra_id':
      return [
        <>
          Create an <b>app registration</b> for the web and add the redirect address below.
        </>,
        <>
          Store the client secret in Secret Manager and paste its resource name below (or use the deployment default secret) — zero redeploy required.
        </>,
        <>
          For directory sync, allow <Code>GroupMember.Read.All</Code> and <Code>User.Read.All</Code> with admin consent.
        </>,
      ];
    case 'generic_oidc':
      return [
        <>
          Create a web client with <b>Authorization Code and PKCE</b> and add the redirect address below.
        </>,
        <>
          Send the groups of a person in the claim <Code>{wizard.form.oidcGroupsClaim || 'groups'}</Code>.
        </>,
        <>
          For confidential clients, reference a Secret Manager secret below. For ThaID, <Code>pid</Code> is only kept as a hash.
        </>,
      ];
    case 'saml_sso':
      return [
        <>
          Create a <b>SAML 2.0</b> app in your IdP and copy the <b>SP Entity ID</b> and <b>ACS URL</b> below.
        </>,
        <>
          Configure NameID (EmailAddress) or an <Code>email</Code> attribute so users match cleanly.
        </>,
        <>
          Paste your IdP Entity ID, SSO URL, and X.509 signing certificate (PEM) on the left. After saving, run <b>Test SSO Sign-In</b>.
        </>,
      ];
    default:
      return [<>Passwords are stored as hashes, never as text.</>, <>The next step checks that an organization admin can sign in.</>];
  }
}

function ProviderFields({ wizard }: { wizard: IdpWizard }) {
  const { form, set } = wizard;
  switch (form.provider) {
    case 'gcp_cloud_identity':
      return (
        <>
          <Field
            id="wizard-gcp-domain"
            testId="wizard-gcp-domain"
            label="Google Workspace domain"
            look="code"
            placeholder="company.example.com"
            value={form.gcpDomain}
            onChange={(gcpDomain) => set({ gcpDomain })}
          />
          <Field
            id="wizard-gcp-customer-id"
            testId="wizard-gcp-customer-id"
            label="Directory customer ID"
            look="code"
            placeholder="C01234567"
            value={form.gcpCustomerId}
            onChange={(gcpCustomerId) => set({ gcpCustomerId })}
          />
          <Field
            id="wizard-gcp-client-id"
            testId="wizard-gcp-client-id"
            label="OAuth client ID (optional)"
            hint="Not needed when Google IAP protects this site."
            look="code"
            placeholder="123456789012-abc.apps.googleusercontent.com"
            value={form.gcpClientId}
            onChange={(gcpClientId) => set({ gcpClientId })}
          />
        </>
      );
    case 'entra_id':
      return (
        <>
          <Field
            id="wizard-entra-tenant"
            testId="wizard-entra-tenant"
            label="Tenant ID"
            look="code"
            placeholder="00000000-0000-0000-0000-000000000000"
            value={form.entraTenantId}
            onChange={wizard.setEntraTenant}
          />
          <Field
            id="wizard-entra-client"
            testId="wizard-entra-client"
            label="Application (client) ID"
            look="code"
            placeholder="11111111-1111-1111-1111-111111111111"
            value={form.entraClientId}
            onChange={(entraClientId) => set({ entraClientId })}
          />
          <Field
            id="wizard-entra-issuer"
            testId="wizard-entra-issuer"
            label="Issuer address"
            hint="Filled in from the tenant ID. Change it only for a national cloud."
            type="url"
            look="code"
            placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
            value={form.entraIssuerUrl}
            onChange={(entraIssuerUrl) => set({ entraIssuerUrl })}
          />
        </>
      );
    case 'generic_oidc':
      return (
        <>
          <Field
            id="wizard-oidc-issuer"
            testId="wizard-oidc-issuer"
            label={wizard.oktaPreset ? 'Okta issuer address' : 'Issuer address'}
            type="url"
            look="code"
            placeholder={
              wizard.oktaPreset
                ? 'https://<your-org>.okta.com/oauth2/default'
                : 'https://idp.company.example.com/oauth2/default'
            }
            value={form.oidcIssuerUrl}
            onChange={(oidcIssuerUrl) => set({ oidcIssuerUrl })}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="wizard-oidc-client"
              testId="wizard-oidc-client"
              label="Client ID"
              look="code"
              placeholder="0oa1bcdef234567890"
              value={form.oidcClientId}
              onChange={(oidcClientId) => set({ oidcClientId })}
            />
            <Field
              id="wizard-oidc-groups-claim"
              testId="wizard-oidc-groups-claim"
              label="Claim with the groups"
              look="code"
              placeholder="groups"
              value={form.oidcGroupsClaim}
              onChange={(oidcGroupsClaim) => set({ oidcGroupsClaim })}
            />
          </div>
          {!wizard.oktaPreset ? (
            <>
              <button
                type="button"
                data-testid="wizard-thaid-preset-toggle"
                aria-pressed={wizard.showThaid}
                onClick={wizard.toggleThaid}
                className={cn('ledger-btn-secondary', wizard.showThaid && 'border-plot text-plot')}
              >
                <Sparkles className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                {wizard.showThaid ? 'Hide national ID fields' : 'Use ThaID or a national ID'}
              </button>
              {wizard.showThaid ? (
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field
                    id="wizard-oidc-scopes"
                    testId="wizard-oidc-scopes"
                    className="sm:col-span-2"
                    label="Scopes"
                    look="code"
                    placeholder="openid pid given_name family_name email"
                    value={form.oidcScopes}
                    onChange={(oidcScopes) => set({ oidcScopes })}
                  />
                  <Field
                    id="wizard-oidc-citizen-claim"
                    testId="wizard-oidc-citizen-claim"
                    label="Claim with the ID"
                    look="code"
                    placeholder="pid"
                    value={form.oidcCitizenIdClaim}
                    onChange={(oidcCitizenIdClaim) => set({ oidcCitizenIdClaim })}
                  />
                  <Field
                    id="wizard-oidc-acr"
                    testId="wizard-oidc-acr"
                    className="sm:col-span-3"
                    label="Required assurance level (optional)"
                    look="code"
                    placeholder="e.g. ial2.3"
                    value={form.oidcAcrValues}
                    onChange={(oidcAcrValues) => set({ oidcAcrValues })}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </>
      );
    case 'saml_sso':
      return (
        <div data-testid="wizard-saml-fields" className="space-y-4">
          <Field
            id="wizard-saml-entity-id"
            testId="wizard-saml-entity-id"
            label="IdP Entity ID"
            look="code"
            required
            placeholder="https://sts.windows.net/<tenant-id>/ or http://www.okta.com/<app-id>"
            value={form.samlEntityId}
            onChange={(samlEntityId) => set({ samlEntityId })}
          />
          <Field
            id="wizard-saml-sso-url"
            testId="wizard-saml-sso-url"
            label="IdP SSO URL"
            type="url"
            look="code"
            required
            placeholder="https://idp.company.example.com/app/saml/sso"
            value={form.samlSsoUrl}
            onChange={(samlSsoUrl) => set({ samlSsoUrl })}
          />
          <Field
            id="wizard-saml-certificate-pem"
            testId="wizard-saml-certificate-pem"
            label="IdP X.509 signing certificate (PEM)"
            look="code"
            rows={4}
            required
            placeholder={'-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----'}
            value={form.samlCertificatePem}
            onChange={(samlCertificatePem) => set({ samlCertificatePem })}
          />
          <Field
            id="wizard-saml-metadata-url"
            testId="wizard-saml-metadata-url"
            label="IdP Metadata URL (optional)"
            type="url"
            look="code"
            placeholder="https://idp.company.example.com/app/saml/metadata"
            hint="Used during preflight checks to confirm your IdP metadata is reachable."
            value={form.samlMetadataUrl}
            onChange={(samlMetadataUrl) => set({ samlMetadataUrl })}
          />
          <CheckField
            id="wizard-saml-allow-idp-initiated"
            testId="wizard-saml-allow-idp-initiated"
            checked={form.samlAllowIdpInitiated}
            onChange={(samlAllowIdpInitiated) => set({ samlAllowIdpInitiated })}
            hint="Keep off for strict SP-initiated protection unless your IdP requires bookmark launches."
          >
            Allow IdP-initiated SAML assertions
          </CheckField>
        </div>
      );
    default:
      return (
        <CheckField
          id="wizard-local-self-reg"
          testId="wizard-local-self-reg"
          checked={form.allowLocalSelfRegistration}
          onChange={(allowLocalSelfRegistration) => set({ allowLocalSelfRegistration })}
          hint="Otherwise an admin creates each account."
        >
          Let people create their own account
        </CheckField>
      );
  }
}

export function StepConnection({ wizard }: { wizard: IdpWizard }) {
  const { form, set, domains } = wizard;
  const { copied, copy } = useCopy();
  const google = form.provider === 'gcp_cloud_identity';
  const saml = form.provider === 'saml_sso';
  const showClientSecretRef = !wizard.local && !saml;

  const values: Array<{ id: string; label: string; value: string | null; testId: string }> = [
    ...(google
      ? [{ id: 'sa', label: 'Service account', value: wizard.serviceAccount, testId: 'wizard-copy-sa-email' }]
      : []),
    ...(google || form.provider === 'entra_id' || form.provider === 'generic_oidc'
      ? [{ id: 'redirect', label: 'Redirect address', value: wizard.redirectUri, testId: 'wizard-copy-redirect-uri' }]
      : []),
    ...(saml
      ? [
          { id: 'saml-entity', label: 'SP Entity ID', value: wizard.samlSpEntityId, testId: 'wizard-copy-saml-entity-id' },
          { id: 'saml-acs', label: 'Reply URL (ACS)', value: wizard.samlAcsUrl, testId: 'wizard-copy-saml-acs-url' },
          { id: 'saml-meta', label: 'SP Metadata URL', value: wizard.samlSpMetadataUrl, testId: 'wizard-copy-saml-metadata-url' },
        ]
      : []),
  ];

  return (
    <div className="grid gap-6 lg:grid-cols-12">
      <div className="space-y-4 lg:col-span-7">
        <ProviderFields wizard={wizard} />

        {showClientSecretRef ? (
          <Field
            id="wizard-client-secret-ref"
            testId="wizard-client-secret-ref"
            label="Client secret in Secret Manager (optional)"
            hint="Read live at sign-in with zero redeploy. Leave empty for PKCE public clients or the deployment default secret."
            look="code"
            placeholder="projects/<project>/secrets/agy-idp-<name>/versions/latest"
            value={form.clientSecretRef}
            onChange={(clientSecretRef) => set({ clientSecretRef })}
          />
        ) : null}

        {wizard.local ? null : (
          <div>
            <Field
              id="wizard-allowed-domains"
              testId="wizard-allowed-domains"
              label="Allowed email domains (optional)"
              hint="Separate them with commas. Also powers email-first domain routing when multiple IdPs are enabled."
              look="code"
              placeholder="e.g. corp.example.com"
              value={form.allowedDomains}
              onChange={(allowedDomains) => set({ allowedDomains })}
            />
            {domains.domains.length + domains.invalid.length > 0 ? (
              <p className="mt-2 flex flex-wrap gap-1.5">
                {domains.domains.map((d) => (
                  <Chip key={d} tone="blue">
                    @{d}
                  </Chip>
                ))}
                {domains.invalid.map((d) => (
                  <Chip key={d} tone="bad">
                    Not a domain: {d}
                  </Chip>
                ))}
              </p>
            ) : null}
          </div>
        )}
      </div>

      <aside className="lg:col-span-5">
        <div className="rounded-2xl bg-paper p-4">
          <h3 className="text-body font-semibold text-secondary-ink">{wizard.local ? 'Good to know' : 'What to do at the provider'}</h3>
          <ol className="mt-3 space-y-3">
            {guideFor(wizard).map((line, i) => (
              <li key={i} className="flex gap-2.5 text-small text-mid [&_b]:font-semibold [&_b]:text-ink">
                <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center rounded-full bg-accent-subtle text-caption font-semibold text-plot">
                  {i + 1}
                </span>
                <span className="min-w-0">{line}</span>
              </li>
            ))}
          </ol>
          {values.length > 0 ? (
            <dl className="mt-4 space-y-3 border-t border-line pt-3.5">
              {values.map((v) => (
                <div key={v.id} className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <dt className="text-caption text-muted">{v.label}</dt>
                    <dd className="font-code text-caption break-all text-ink">{v.value ?? 'Found by itself on Cloud Run'}</dd>
                  </div>
                  {v.value ? (
                    <CopyChip testId={v.testId} name="Copy" value={v.value} copied={copied === v.id} onCopy={() => copy(v.id, v.value!)} />
                  ) : null}
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
