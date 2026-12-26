import { useEffect, useState } from 'react';
import type { IdpProvider, IdpRoleManagementMode, IdpSourceConfig } from '@agy/shared';
import { Split, UserCog } from 'lucide-react';
import { createIdpSource, updateIdpConfig, updateIdpSource } from '../../api/client';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { IconTile } from '../ui/Chip';
import { CopyChip, Notice, useCopy } from './controls';
import { CheckField, ChoiceTile, Field, SelectField } from './fields';
import { isLocalProvider, sourceTypeLabel } from './signInData';

export const SCIM_UNREACHABLE_TEXT =
  'External identity providers cannot reach the SCIM endpoint while Google Cloud IAP protects this console. Enable public SCIM routing in deployment settings.';

export interface AccessSourceDrawerProps {
  open: boolean;
  editingSource: IdpSourceConfig | null;
  sources: IdpSourceConfig[];
  defaultRoleMode: IdpRoleManagementMode;
  scimBaseUrl: string | null;
  canAddSaml: boolean;
  localAuthEnabled?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

const EMPTY = {
  name: '',
  provider: 'entra_id' as IdpProvider,
  roleMode: 'platform_managed' as IdpRoleManagementMode,
  isPrimary: true,
  priority: '10',
  allowedDomains: '',
  entraTenantId: '',
  entraClientId: '',
  entraIssuerUrl: '',
  gcpDomain: '',
  gcpCustomerId: '',
  gcpClientId: '',
  oidcIssuerUrl: '',
  oidcClientId: '',
  oidcGroupsClaim: 'groups',
  samlEntityId: '',
  samlSsoUrl: '',
  samlCertificatePem: '',
  samlMetadataUrl: '',
  samlAllowIdpInitiated: false,
  clientSecretRef: '',
  scimEnabled: false,
  syncInterval: '15',
  autoOffboard: true,
};
type SourceForm = typeof EMPTY;

function formOf(source: IdpSourceConfig, defaultRoleMode: IdpRoleManagementMode): SourceForm {
  return {
    name: source.name,
    provider: isLocalProvider(source.provider) ? 'standalone_local' : source.provider,
    roleMode: source.roleManagementMode ?? defaultRoleMode,
    isPrimary: source.isPrimary,
    priority: String(source.priority),
    allowedDomains: (source.allowedDomains ?? []).join(', '),
    entraTenantId: source.entraTenantId ?? '',
    entraClientId: source.entraClientId ?? '',
    entraIssuerUrl: source.entraIssuerUrl ?? '',
    gcpDomain: source.gcpDomain ?? '',
    gcpCustomerId: source.gcpCustomerId ?? '',
    gcpClientId: source.gcpClientId ?? '',
    oidcIssuerUrl: source.oidcIssuerUrl ?? '',
    oidcClientId: source.oidcClientId ?? '',
    oidcGroupsClaim: source.oidcGroupsClaim || 'groups',
    samlEntityId: source.samlEntityId ?? '',
    samlSsoUrl: source.samlSsoUrl ?? '',
    samlCertificatePem: source.samlCertificatePem ?? source.samlCertPem ?? '',
    samlMetadataUrl: source.samlMetadataUrl ?? '',
    samlAllowIdpInitiated: Boolean(source.samlAllowIdpInitiated),
    clientSecretRef: source.clientSecretRef ?? '',
    scimEnabled: Boolean(source.scimEnabled),
    syncInterval: String(source.syncIntervalMinutes ?? 15),
    autoOffboard: Boolean(source.autoOffboardEnabled),
  };
}

/** The first outside source becomes the primary one. Later ones come after the ones that exist. */
function newForm(sources: readonly IdpSourceConfig[]): SourceForm {
  const first = sources.every((s) => isLocalProvider(s.provider));
  const last = sources.reduce((max, s) => Math.max(max, s.priority), 10);
  return { ...EMPTY, name: sourceTypeLabel(EMPTY.provider), isPrimary: first, priority: first ? '10' : String(Math.min(1000, last + 10)) };
}

const entraIssuer = (tenantId: string) =>
  tenantId.trim() ? `https://login.microsoftonline.com/${encodeURIComponent(tenantId.trim())}/v2.0` : '';

/** Only the fields that belong to this kind of source. */
function connectionOf(f: SourceForm) {
  switch (f.provider) {
    case 'entra_id':
      return {
        entraTenantId: f.entraTenantId.trim(),
        entraClientId: f.entraClientId.trim(),
        entraIssuerUrl: f.entraIssuerUrl.trim() || entraIssuer(f.entraTenantId),
      };
    case 'gcp_cloud_identity':
      return { gcpDomain: f.gcpDomain.trim(), gcpCustomerId: f.gcpCustomerId.trim(), gcpClientId: f.gcpClientId.trim() };
    case 'generic_oidc':
      return {
        oidcIssuerUrl: f.oidcIssuerUrl.trim(),
        oidcClientId: f.oidcClientId.trim(),
        oidcGroupsClaim: f.oidcGroupsClaim.trim() || 'groups',
      };
    case 'saml_sso':
      return {
        samlEntityId: f.samlEntityId.trim() || null,
        samlSsoUrl: f.samlSsoUrl.trim() || null,
        samlCertificatePem: f.samlCertificatePem.trim() || null,
        samlMetadataUrl: f.samlMetadataUrl.trim() || null,
        samlAllowIdpInitiated: f.samlAllowIdpInitiated,
      };
    default:
      return {};
  }
}

/** All settings of one sign-in source on one form. */
export function AccessSourceDrawer({
  open,
  editingSource,
  sources,
  defaultRoleMode,
  scimBaseUrl,
  canAddSaml,
  localAuthEnabled = true,
  onClose,
  onSaved,
}: AccessSourceDrawerProps) {
  const { pushToast } = useToast();
  const { copied, copy } = useCopy();
  const [form, setForm] = useState<SourceForm>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<SourceForm>) => setForm((f) => ({ ...f, ...patch }));
  const outside = !isLocalProvider(form.provider);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setForm(editingSource ? formOf(editingSource, defaultRoleMode) : newForm(sources));
  }, [open, editingSource, sources, defaultRoleMode]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const name = form.name.trim();
    if (name.length < 2) {
      setError('Enter a name with at least 2 characters.');
      return;
    }
    const rules = {
      roleManagementMode: form.roleMode,
      syncIntervalMinutes: Math.max(5, Math.min(1440, Math.round(Number(form.syncInterval) || 15))),
      autoOffboardEnabled: form.autoOffboard,
    };
    const fields = {
      name,
      provider: form.provider,
      isPrimary: form.isPrimary,
      priority: Math.max(1, Math.min(1000, Math.round(Number(form.priority) || 10))),
      allowedDomains: form.allowedDomains
        .split(/[,\s]+/)
        .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
        .filter(Boolean),
      ...rules,
      ...(outside ? { clientSecretRef: form.clientSecretRef.trim() || null, scimEnabled: form.scimEnabled } : {}),
      ...connectionOf(form),
    };
    setSaving(true);
    try {
      if (editingSource) await updateIdpSource(editingSource.sourceId, fields);
      else await createIdpSource({ ...fields, enabled: true });
      if (form.isPrimary) await updateIdpConfig({ activeProvider: form.provider, ...rules, ...connectionOf(form) });
      pushToast({ variant: 'success', title: editingSource ? `Updated "${name}"` : `Connected "${name}"` });
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save identity provider.');
    } finally {
      setSaving(false);
    }
  }

  const metadataUrl = `${window.location.origin}/api/v1/auth/saml/metadata/${editingSource ? encodeURIComponent(editingSource.sourceId) : '<source-id>'}`;
  const acsUrl = `${window.location.origin}/api/v1/auth/saml/acs`;

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !saving && onClose()}
      title={editingSource ? `Edit ${editingSource.name}` : 'Add identity provider'}
      subtitle="Changes take effect immediately."
      testId="identity-source-config-drawer"
      widthClass="max-w-xl"
      footer={
        <>
          <button type="button" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            Cancel
          </button>
          <button
            type="submit"
            form="identity-source-config-form"
            data-testid="btn-save-source-config"
            className="ledger-btn-primary"
            disabled={saving}
          >
            {saving ? 'Saving…' : editingSource ? 'Save changes' : 'Add provider'}
          </button>
        </>
      }
    >
      <form id="identity-source-config-form" onSubmit={(e) => void save(e)} className="space-y-4">
        {error ? (
          <Notice tone="bad" role="alert">
            {error}
          </Notice>
        ) : null}

        <SelectField
          id="src-provider"
          testId="src-provider"
          label="Provider type"
          value={form.provider}
          onChange={(next) => {
            const provider = next as IdpProvider;
            set({ provider, ...(editingSource ? {} : { name: sourceTypeLabel(provider) }) });
          }}
          options={[
            { value: 'entra_id', label: 'Microsoft Entra ID' },
            { value: 'gcp_cloud_identity', label: 'Google Cloud Identity' },
            { value: 'generic_oidc', label: 'OpenID Connect (Okta, Ping, ThaID)' },
            ...(canAddSaml || editingSource?.provider === 'saml_sso' ? [{ value: 'saml_sso', label: 'SAML 2.0 (Okta, Entra ID, ADFS)' }] : []),
            ...(localAuthEnabled || (editingSource && isLocalProvider(editingSource.provider))
              ? [{ value: 'standalone_local', label: 'Local accounts' }]
              : []),
          ]}
          hintTestId="src-provider-hint"
          hint={
            canAddSaml
              ? undefined
              : editingSource?.provider === 'saml_sso'
                ? 'Google Cloud IAP protects this console and intercepts requests before SAML 2.0 sign-in can start.'
                : 'SAML 2.0 is unavailable while Google Cloud IAP protects this console.'
          }
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="src-name"
            testId="src-name"
            label="Display name"
            required
            placeholder="e.g. Corporate Entra ID"
            value={form.name}
            onChange={(name) => set({ name })}
          />
          <Field
            id="src-priority"
            label="Priority (lower takes precedence)"
            type="number"
            look="figures"
            min={1}
            max={1000}
            value={form.priority}
            onChange={(priority) => set({ priority })}
          />
        </div>

        <div role="group" aria-label="Role assignment">
          <p className="ledger-label">Role assignment</p>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <ChoiceTile
              testId="src-role-mode-platform-managed"
              selected={form.roleMode === 'platform_managed'}
              onClick={() => set({ roleMode: 'platform_managed' })}
              icon={<IconTile icon={UserCog} size="sm" />}
              title="Manage in console"
              text="Admins assign roles on the People page."
            />
            <ChoiceTile
              testId="src-role-mode-idp-group-mapped"
              selected={form.roleMode === 'idp_group_mapped'}
              onClick={() => set({ roleMode: 'idp_group_mapped' })}
              icon={<IconTile icon={Split} size="sm" />}
              title="Identity provider groups"
              text="Directory groups assign teams and roles."
            />
          </div>
        </div>

        {form.provider === 'entra_id' ? (
          <div className="space-y-4 border-t border-line pt-4">
            <Field
              id="src-entra-tenant"
              testId="src-entra-tenant"
              label="Tenant ID"
              look="code"
              placeholder="00000000-0000-0000-0000-000000000000"
              value={form.entraTenantId}
              onChange={(entraTenantId) => {
                // Follows the tenant until someone writes their own address.
                const follows = !form.entraIssuerUrl.trim() || form.entraIssuerUrl === entraIssuer(form.entraTenantId);
                set({ entraTenantId, ...(follows ? { entraIssuerUrl: entraIssuer(entraTenantId) } : {}) });
              }}
            />
            <Field
              id="src-entra-client"
              testId="src-entra-client"
              label="Application (client) ID"
              look="code"
              placeholder="11111111-1111-1111-1111-111111111111"
              value={form.entraClientId}
              onChange={(entraClientId) => set({ entraClientId })}
            />
            <Field
              id="src-entra-issuer"
              label="Issuer URL"
              type="url"
              look="code"
              placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
              value={form.entraIssuerUrl}
              onChange={(entraIssuerUrl) => set({ entraIssuerUrl })}
            />
          </div>
        ) : form.provider === 'gcp_cloud_identity' ? (
          <div className="space-y-4 border-t border-line pt-4">
            <Field
              id="src-gcp-domain"
              testId="src-gcp-domain"
              label="Google Workspace domain"
              look="code"
              placeholder="company.example.com"
              value={form.gcpDomain}
              onChange={(gcpDomain) => set({ gcpDomain })}
            />
            <Field
              id="src-gcp-customer"
              label="Directory customer ID"
              look="code"
              placeholder="C01234567"
              value={form.gcpCustomerId}
              onChange={(gcpCustomerId) => set({ gcpCustomerId })}
            />
            <Field
              id="src-gcp-client"
              label="OAuth client ID (optional behind Google Cloud IAP)"
              look="code"
              placeholder="123456789012-abc.apps.googleusercontent.com"
              value={form.gcpClientId}
              onChange={(gcpClientId) => set({ gcpClientId })}
            />
          </div>
        ) : form.provider === 'generic_oidc' ? (
          <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
            <Field
              id="src-oidc-issuer"
              testId="src-oidc-issuer"
              className="sm:col-span-2"
              label="Issuer URL"
              type="url"
              look="code"
              placeholder="https://idp.company.example.com/oauth2/default"
              value={form.oidcIssuerUrl}
              onChange={(oidcIssuerUrl) => set({ oidcIssuerUrl })}
            />
            <Field id="src-oidc-client" label="Client ID" look="code" value={form.oidcClientId} onChange={(oidcClientId) => set({ oidcClientId })} />
            <Field
              id="src-oidc-groups"
              label="Groups claim"
              look="code"
              value={form.oidcGroupsClaim}
              onChange={(oidcGroupsClaim) => set({ oidcGroupsClaim })}
            />
          </div>
        ) : form.provider === 'saml_sso' ? (
          <div data-testid="src-saml-fields" className="space-y-4 border-t border-line pt-4">
            <dl className="space-y-2.5 rounded-xl bg-paper p-3.5 text-small">
              {[
                { id: 'saml-meta', label: 'SP Metadata URL (Entity ID)', value: metadataUrl, valueTestId: 'saml-sp-metadata-url', testId: 'btn-copy-saml-metadata-url' },
                { id: 'saml-acs', label: 'Assertion Consumer Service (ACS) URL', value: acsUrl, valueTestId: undefined, testId: 'btn-copy-saml-acs-url' },
              ].map((row) => (
                <div key={row.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <dt className="text-caption text-muted">{row.label}</dt>
                    <dd data-testid={row.valueTestId} title={row.value} className="truncate font-code text-caption text-ink">
                      {row.value}
                    </dd>
                  </div>
                  <CopyChip testId={row.testId} name="Copy" value={row.value} copied={copied === row.id} onCopy={() => copy(row.id, row.value)} />
                </div>
              ))}
            </dl>
            <Field
              id="src-saml-entity-id"
              testId="src-saml-entity-id"
              label="IdP Entity ID"
              look="code"
              required
              placeholder="https://sts.windows.net/<tenant-id>/"
              value={form.samlEntityId}
              onChange={(samlEntityId) => set({ samlEntityId })}
            />
            <Field
              id="src-saml-sso-url"
              testId="src-saml-sso-url"
              label="IdP SSO URL"
              type="url"
              look="code"
              required
              placeholder="https://idp.company.example.com/app/saml/sso"
              value={form.samlSsoUrl}
              onChange={(samlSsoUrl) => set({ samlSsoUrl })}
            />
            <Field
              id="src-saml-certificate-pem"
              testId="src-saml-certificate-pem"
              label="Signing certificate (PEM)"
              look="code"
              rows={4}
              required
              placeholder={'-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----'}
              value={form.samlCertificatePem}
              onChange={(samlCertificatePem) => set({ samlCertificatePem })}
            />
            <Field
              id="src-saml-metadata-url"
              testId="src-saml-metadata-url"
              label="IdP metadata URL (optional)"
              type="url"
              look="code"
              placeholder="https://idp.company.example.com/app/saml/metadata"
              value={form.samlMetadataUrl}
              onChange={(samlMetadataUrl) => set({ samlMetadataUrl })}
            />
            <CheckField
              id="src-saml-allow-idp-initiated"
              testId="src-saml-allow-idp-initiated"
              checked={form.samlAllowIdpInitiated}
              onChange={(samlAllowIdpInitiated) => set({ samlAllowIdpInitiated })}
              hint="Keep off for strict SP-initiated protection unless your IdP requires bookmark launches."
            >
              Allow IdP-initiated SAML assertions
            </CheckField>
          </div>
        ) : null}

        {outside && form.provider !== 'saml_sso' ? (
          <Field
            id="src-client-secret-ref"
            testId="src-client-secret-ref"
            label="Client secret in Secret Manager (optional)"
            hint="Leave blank to use the deployment default secret."
            look="code"
            placeholder="projects/<project>/secrets/<secret>/versions/latest"
            value={form.clientSecretRef}
            onChange={(clientSecretRef) => set({ clientSecretRef })}
          />
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="src-allowed-domains"
            label="Allowed email domains (optional)"
            look="code"
            placeholder="company.example.com"
            value={form.allowedDomains}
            onChange={(allowedDomains) => set({ allowedDomains })}
          />
          <Field
            id="src-sync-interval"
            label="Sync interval (minutes)"
            type="number"
            look="figures"
            min={5}
            max={1440}
            value={form.syncInterval}
            onChange={(syncInterval) => set({ syncInterval })}
          />
        </div>

        <div className="space-y-3 border-t border-line pt-4">
          <CheckField checked={form.isPrimary} onChange={(isPrimary) => set({ isPrimary })}>
            Primary identity provider
          </CheckField>
          {outside ? (
            <>
              <CheckField checked={form.autoOffboard} onChange={(autoOffboard) => set({ autoOffboard })}>
                Automatically offboard users and revoke keys when removed from the directory
              </CheckField>
              <CheckField
                testId="src-scim-enabled"
                checked={form.scimEnabled}
                onChange={(scimEnabled) => set({ scimEnabled })}
                hintTestId="src-scim-address"
                hint={scimBaseUrl ? `SCIM endpoint URL: ${scimBaseUrl}` : SCIM_UNREACHABLE_TEXT}
              >
                Enable SCIM user provisioning
              </CheckField>
            </>
          ) : null}
        </div>
      </form>
    </SlideOverDrawer>
  );
}
