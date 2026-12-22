import { useEffect, useState } from 'react';
import type { IdpProvider, IdpRoleManagementMode, IdpSourceConfig } from '@agy/shared';
import { Check, Copy } from 'lucide-react';
import { createIdpSource, updateIdpConfig, updateIdpSource } from '../../api/client';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';

export const SCIM_UNREACHABLE_TEXT =
  'Outside identity providers cannot reach this site yet, because Google sign-in sits in front of it. An administrator can enable SCIM access in deployment settings.';

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatSourceProviderLabel(provider: IdpProvider): string {
  if (provider === 'saml_sso') return 'SAML 2.0 sign-in';
  return formatIdpProviderLabel(provider);
}

export interface AccessSourceDrawerProps {
  open: boolean;
  editingSource: IdpSourceConfig | null;
  initialProvider?: IdpProvider;
  sources: IdpSourceConfig[];
  defaultRoleMode: IdpRoleManagementMode;
  scimBaseUrl: string | null;
  canAddSaml: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function AccessSourceDrawer({
  open,
  editingSource,
  initialProvider,
  sources,
  defaultRoleMode,
  scimBaseUrl,
  canAddSaml,
  onClose,
  onSaved,
}: AccessSourceDrawerProps) {
  const { pushToast } = useToast();

  const [srcName, setSrcName] = useState('');
  const [srcProvider, setSrcProvider] = useState<IdpProvider>('entra_id');
  const [srcRoleMode, setSrcRoleMode] = useState<IdpRoleManagementMode>('platform_managed');
  const [srcIsPrimary, setSrcIsPrimary] = useState(true);
  const [srcPriority, setSrcPriority] = useState('10');
  const [srcAllowedDomains, setSrcAllowedDomains] = useState('');
  const [srcEntraTenantId, setSrcEntraTenantId] = useState('');
  const [srcEntraClientId, setSrcEntraClientId] = useState('');
  const [srcEntraIssuerUrl, setSrcEntraIssuerUrl] = useState('');
  const [srcGcpDomain, setSrcGcpDomain] = useState('');
  const [srcGcpCustomerId, setSrcGcpCustomerId] = useState('');
  const [srcGcpClientId, setSrcGcpClientId] = useState('');
  const [srcOidcIssuerUrl, setSrcOidcIssuerUrl] = useState('');
  const [srcOidcClientId, setSrcOidcClientId] = useState('');
  const [srcOidcGroupsClaim, setSrcOidcGroupsClaim] = useState('groups');
  const [srcSamlEntityId, setSrcSamlEntityId] = useState('');
  const [srcSamlSsoUrl, setSrcSamlSsoUrl] = useState('');
  const [srcSamlCertificatePem, setSrcSamlCertificatePem] = useState('');
  const [srcClientSecretRef, setSrcClientSecretRef] = useState('');
  const [srcScimEnabled, setSrcScimEnabled] = useState(false);
  const [srcSyncInterval, setSrcSyncInterval] = useState('15');
  const [srcAutoOffboard, setSrcAutoOffboard] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (editingSource) {
      setSrcName(editingSource.name);
      setSrcProvider(
        isStandaloneProvider(editingSource.provider) ? 'standalone_local' : editingSource.provider,
      );
      setSrcRoleMode(editingSource.roleManagementMode ?? defaultRoleMode);
      setSrcIsPrimary(editingSource.isPrimary);
      setSrcPriority(String(editingSource.priority));
      setSrcAllowedDomains((editingSource.allowedDomains ?? []).join(', '));
      setSrcEntraTenantId(editingSource.entraTenantId ?? '');
      setSrcEntraClientId(editingSource.entraClientId ?? '');
      setSrcEntraIssuerUrl(editingSource.entraIssuerUrl ?? '');
      setSrcGcpDomain(editingSource.gcpDomain ?? '');
      setSrcGcpCustomerId(editingSource.gcpCustomerId ?? '');
      setSrcGcpClientId(editingSource.gcpClientId ?? '');
      setSrcOidcIssuerUrl(editingSource.oidcIssuerUrl ?? '');
      setSrcOidcClientId(editingSource.oidcClientId ?? '');
      setSrcOidcGroupsClaim(editingSource.oidcGroupsClaim || 'groups');
      setSrcSamlEntityId(editingSource.samlEntityId ?? '');
      setSrcSamlSsoUrl(editingSource.samlSsoUrl ?? '');
      setSrcSamlCertificatePem(editingSource.samlCertificatePem ?? '');
      setSrcClientSecretRef(editingSource.clientSecretRef ?? '');
      setSrcScimEnabled(Boolean(editingSource.scimEnabled));
      setSrcSyncInterval(String(editingSource.syncIntervalMinutes ?? 15));
      setSrcAutoOffboard(Boolean(editingSource.autoOffboardEnabled));
    } else {
      const onlyLocalExists =
        sources.length === 0 || sources.every((s) => isStandaloneProvider(s.provider));
      const nextProvider = initialProvider ?? 'entra_id';
      setSrcProvider(nextProvider);
      setSrcName(formatSourceProviderLabel(nextProvider));
      setSrcRoleMode('platform_managed');
      setSrcIsPrimary(onlyLocalExists);
      const maxPrio = sources.reduce((acc, s) => Math.max(acc, s.priority), 10);
      setSrcPriority(onlyLocalExists ? '10' : String(Math.min(1000, maxPrio + 10)));
      setSrcAllowedDomains('');
      setSrcEntraTenantId('');
      setSrcEntraClientId('');
      setSrcEntraIssuerUrl('');
      setSrcGcpDomain('');
      setSrcGcpCustomerId('');
      setSrcGcpClientId('');
      setSrcOidcIssuerUrl('');
      setSrcOidcClientId('');
      setSrcOidcGroupsClaim('groups');
      setSrcSamlEntityId('');
      setSrcSamlSsoUrl('');
      setSrcSamlCertificatePem('');
      setSrcClientSecretRef('');
      setSrcScimEnabled(false);
      setSrcSyncInterval('15');
      setSrcAutoOffboard(true);
    }
  }, [open, editingSource, initialProvider, sources, defaultRoleMode]);

  function copyValue(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1800);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedName = srcName.trim();
    if (trimmedName.length < 2) {
      setError('Enter a name with at least 2 characters.');
      return;
    }
    const domains = srcAllowedDomains
      .split(/[,\s]+/)
      .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
      .filter(Boolean);
    const numericPriority = Math.max(1, Math.min(1000, Math.round(Number(srcPriority) || 10)));
    const numericInterval = Math.max(5, Math.min(1440, Math.round(Number(srcSyncInterval) || 15)));
    const entraIssuer =
      srcEntraIssuerUrl.trim() ||
      (srcEntraTenantId.trim()
        ? `https://login.microsoftonline.com/${encodeURIComponent(srcEntraTenantId.trim())}/v2.0`
        : '');

    const sharedFields = {
      name: trimmedName,
      provider: srcProvider,
      isPrimary: srcIsPrimary,
      priority: numericPriority,
      allowedDomains: domains,
      roleManagementMode: srcRoleMode,
      syncIntervalMinutes: numericInterval,
      autoOffboardEnabled: srcAutoOffboard,
      ...(!isStandaloneProvider(srcProvider)
        ? {
            clientSecretRef: srcClientSecretRef.trim() || null,
            scimEnabled: srcScimEnabled,
          }
        : {}),
      ...(srcProvider === 'entra_id'
        ? {
            entraTenantId: srcEntraTenantId.trim(),
            entraClientId: srcEntraClientId.trim(),
            entraIssuerUrl: entraIssuer,
          }
        : {}),
      ...(srcProvider === 'gcp_cloud_identity'
        ? {
            gcpDomain: srcGcpDomain.trim(),
            gcpCustomerId: srcGcpCustomerId.trim(),
            gcpClientId: srcGcpClientId.trim(),
          }
        : {}),
      ...(srcProvider === 'generic_oidc'
        ? {
            oidcIssuerUrl: srcOidcIssuerUrl.trim(),
            oidcClientId: srcOidcClientId.trim(),
            oidcGroupsClaim: srcOidcGroupsClaim.trim() || 'groups',
          }
        : {}),
      ...(srcProvider === 'saml_sso'
        ? {
            samlEntityId: srcSamlEntityId.trim() || null,
            samlSsoUrl: srcSamlSsoUrl.trim() || null,
            samlCertificatePem: srcSamlCertificatePem.trim() || null,
          }
        : {}),
    };

    const primaryConfigPatch = {
      activeProvider: srcProvider,
      roleManagementMode: srcRoleMode,
      syncIntervalMinutes: numericInterval,
      autoOffboardEnabled: srcAutoOffboard,
      ...(srcProvider === 'entra_id'
        ? {
            entraTenantId: srcEntraTenantId.trim(),
            entraClientId: srcEntraClientId.trim(),
            entraIssuerUrl: entraIssuer,
          }
        : {}),
      ...(srcProvider === 'gcp_cloud_identity'
        ? {
            gcpDomain: srcGcpDomain.trim(),
            gcpCustomerId: srcGcpCustomerId.trim(),
            gcpClientId: srcGcpClientId.trim(),
          }
        : {}),
      ...(srcProvider === 'generic_oidc'
        ? {
            oidcIssuerUrl: srcOidcIssuerUrl.trim(),
            oidcClientId: srcOidcClientId.trim(),
            oidcGroupsClaim: srcOidcGroupsClaim.trim() || 'groups',
          }
        : {}),
      ...(srcProvider === 'saml_sso'
        ? {
            samlEntityId: srcSamlEntityId.trim() || null,
            samlSsoUrl: srcSamlSsoUrl.trim() || null,
            samlCertificatePem: srcSamlCertificatePem.trim() || null,
          }
        : {}),
    };

    setSaving(true);
    try {
      if (editingSource) {
        await updateIdpSource(editingSource.sourceId, sharedFields);
        if (srcIsPrimary) await updateIdpConfig(primaryConfigPatch);
        pushToast({
          variant: 'success',
          title: `Updated "${trimmedName}"`,
          description: 'Sign-in source settings saved.',
        });
      } else {
        await createIdpSource({ ...sharedFields, enabled: true });
        if (srcIsPrimary) await updateIdpConfig(primaryConfigPatch);
        pushToast({
          variant: 'success',
          title: `Connected "${trimmedName}"`,
          description: 'Sign-in source added without redeploying.',
        });
      }
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save sign-in source.');
    } finally {
      setSaving(false);
    }
  }

  const spMetadataUrl = editingSource
    ? `${window.location.origin}/api/v1/auth/saml/metadata/${encodeURIComponent(editingSource.sourceId)}`
    : `${window.location.origin}/api/v1/auth/saml/metadata/<source-id>`;
  const acsUrl = `${window.location.origin}/api/v1/auth/saml/acs`;

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !saving && onClose()}
      title={editingSource ? `Edit ${editingSource.name}` : 'Add sign-in source'}
      subtitle="Update provider credentials, role mode, and SCIM provisioning."
      testId="identity-source-config-drawer"
      widthClass="max-w-xl"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="identity-source-config-form"
            data-testid="btn-save-source-config"
            className="ledger-btn-primary"
            disabled={saving}
          >
            {saving ? 'Saving…' : editingSource ? 'Save changes' : 'Add source'}
          </button>
        </>
      }
    >
      <form id="identity-source-config-form" onSubmit={handleSubmit} className="space-y-4">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        <div>
          <label htmlFor="src-provider" className="ledger-label">
            Provider
          </label>
          <select
            id="src-provider"
            data-testid="src-provider"
            value={srcProvider}
            onChange={(e) => {
              const next = e.target.value as IdpProvider;
              setSrcProvider(next);
              if (!editingSource) setSrcName(formatSourceProviderLabel(next));
            }}
            className="ledger-input"
          >
            <option value="entra_id">Microsoft Entra ID</option>
            <option value="gcp_cloud_identity">Google Cloud Identity</option>
            <option value="generic_oidc">Company sign-in (OIDC — Okta, Ping, ThaID)</option>
            {canAddSaml || editingSource?.provider === 'saml_sso' ? (
              <option value="saml_sso">SAML 2.0 (Okta, Entra ID, ADFS)</option>
            ) : null}
            <option value="standalone_local">Local accounts</option>
          </select>
          <p className="ledger-hint" data-testid="src-provider-hint">
            {canAddSaml
              ? 'Changes take effect immediately without redeploying.'
              : editingSource?.provider === 'saml_sso'
                ? 'Google sign-in protects this site, so people must pass it before SAML sign-in can start.'
                : 'SAML is hidden because Google sign-in already protects this site.'}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="src-name" className="ledger-label">
              Display name
            </label>
            <input
              id="src-name"
              data-testid="src-name"
              type="text"
              required
              value={srcName}
              onChange={(e) => setSrcName(e.target.value)}
              placeholder="e.g. Corporate Entra ID"
              className="ledger-input"
            />
          </div>
          <div>
            <label htmlFor="src-priority" className="ledger-label">
              Priority (lower wins)
            </label>
            <input
              id="src-priority"
              type="number"
              min={1}
              max={1000}
              value={srcPriority}
              onChange={(e) => setSrcPriority(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        {/* Role assignment mode */}
        <div className="space-y-2">
          <span className="ledger-label">Role assignment</span>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              data-testid="src-role-mode-platform-managed"
              onClick={() => setSrcRoleMode('platform_managed')}
              className={cn(
                'rounded-lg border p-3 text-left text-small transition-colors',
                srcRoleMode === 'platform_managed'
                  ? 'border-plot bg-accent-subtle/60'
                  : 'border-line bg-card hover:bg-surface-hover',
              )}
            >
              <span className="font-semibold text-ink">Manage roles here</span>
              <p className="mt-1 text-caption text-mid">
                Sync people and offboarding from your provider, while admins set roles in this
                console.
              </p>
            </button>

            <button
              type="button"
              data-testid="src-role-mode-idp-group-mapped"
              onClick={() => setSrcRoleMode('idp_group_mapped')}
              className={cn(
                'rounded-lg border p-3 text-left text-small transition-colors',
                srcRoleMode === 'idp_group_mapped'
                  ? 'border-plot bg-accent-subtle/60'
                  : 'border-line bg-card hover:bg-surface-hover',
              )}
            >
              <span className="font-semibold text-ink">Map roles from groups</span>
              <p className="mt-1 text-caption text-mid">
                Security groups assign teams and roles on every sign-in and directory sync.
              </p>
            </button>
          </div>
        </div>

        {srcProvider === 'entra_id' ? (
          <div className="space-y-3 border-t border-line pt-4">
            <div>
              <label htmlFor="src-entra-tenant" className="ledger-label">
                Entra tenant ID
              </label>
              <input
                id="src-entra-tenant"
                data-testid="src-entra-tenant"
                type="text"
                placeholder="00000000-0000-0000-0000-000000000000"
                value={srcEntraTenantId}
                onChange={(e) => {
                  const next = e.target.value;
                  setSrcEntraTenantId(next);
                  if (!srcEntraIssuerUrl.trim() && next.trim()) {
                    setSrcEntraIssuerUrl(
                      `https://login.microsoftonline.com/${encodeURIComponent(next.trim())}/v2.0`,
                    );
                  }
                }}
                className="ledger-input font-code"
              />
            </div>
            <div>
              <label htmlFor="src-entra-client" className="ledger-label">
                Application client ID
              </label>
              <input
                id="src-entra-client"
                data-testid="src-entra-client"
                type="text"
                placeholder="11111111-1111-1111-1111-111111111111"
                value={srcEntraClientId}
                onChange={(e) => setSrcEntraClientId(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
            <div>
              <label htmlFor="src-entra-issuer" className="ledger-label">
                OIDC issuer URL
              </label>
              <input
                id="src-entra-issuer"
                type="url"
                placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                value={srcEntraIssuerUrl}
                onChange={(e) => setSrcEntraIssuerUrl(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
          </div>
        ) : srcProvider === 'gcp_cloud_identity' ? (
          <div className="space-y-3 border-t border-line pt-4">
            <div>
              <label htmlFor="src-gcp-domain" className="ledger-label">
                Google Workspace domain
              </label>
              <input
                id="src-gcp-domain"
                data-testid="src-gcp-domain"
                type="text"
                placeholder="company.example.com"
                value={srcGcpDomain}
                onChange={(e) => setSrcGcpDomain(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
            <div>
              <label htmlFor="src-gcp-customer" className="ledger-label">
                Directory customer ID
              </label>
              <input
                id="src-gcp-customer"
                type="text"
                placeholder="C01234567"
                value={srcGcpCustomerId}
                onChange={(e) => setSrcGcpCustomerId(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
            <div>
              <label htmlFor="src-gcp-client" className="ledger-label">
                OAuth client ID (optional behind Google sign-in)
              </label>
              <input
                id="src-gcp-client"
                type="text"
                placeholder="123456789012-abc.apps.googleusercontent.com"
                value={srcGcpClientId}
                onChange={(e) => setSrcGcpClientId(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
          </div>
        ) : srcProvider === 'generic_oidc' ? (
          <div className="space-y-3 border-t border-line pt-4">
            <div>
              <label htmlFor="src-oidc-issuer" className="ledger-label">
                OIDC issuer URL
              </label>
              <input
                id="src-oidc-issuer"
                data-testid="src-oidc-issuer"
                type="url"
                placeholder="https://idp.company.example.com/oauth2/default"
                value={srcOidcIssuerUrl}
                onChange={(e) => setSrcOidcIssuerUrl(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="src-oidc-client" className="ledger-label">
                  Client ID
                </label>
                <input
                  id="src-oidc-client"
                  type="text"
                  value={srcOidcClientId}
                  onChange={(e) => setSrcOidcClientId(e.target.value)}
                  className="ledger-input font-code"
                />
              </div>
              <div>
                <label htmlFor="src-oidc-groups" className="ledger-label">
                  Groups claim name
                </label>
                <input
                  id="src-oidc-groups"
                  type="text"
                  value={srcOidcGroupsClaim}
                  onChange={(e) => setSrcOidcGroupsClaim(e.target.value)}
                  className="ledger-input font-code"
                />
              </div>
            </div>
          </div>
        ) : srcProvider === 'saml_sso' ? (
          <div data-testid="src-saml-fields" className="space-y-3 border-t border-line pt-4">
            <div className="space-y-2 rounded-lg border border-line bg-paper p-3 text-small">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-caption text-muted">SP Metadata URL (Entity ID)</p>
                  <code
                    data-testid="saml-sp-metadata-url"
                    className="block truncate text-caption text-ink"
                    title={spMetadataUrl}
                  >
                    {spMetadataUrl}
                  </code>
                </div>
                <button
                  type="button"
                  data-testid="btn-copy-saml-metadata-url"
                  onClick={() => copyValue('saml-meta', spMetadataUrl)}
                  className="ledger-btn-secondary h-8 shrink-0 px-2.5 text-caption"
                >
                  {copiedKey === 'saml-meta' ? (
                    <Check className="size-3.5 text-positive" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copiedKey === 'saml-meta' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-line pt-2">
                <div className="min-w-0 flex-1">
                  <p className="text-caption text-muted">Assertion Consumer Service (ACS) URL</p>
                  <code className="block truncate text-caption text-ink" title={acsUrl}>
                    {acsUrl}
                  </code>
                </div>
                <button
                  type="button"
                  data-testid="btn-copy-saml-acs-url"
                  onClick={() => copyValue('saml-acs', acsUrl)}
                  className="ledger-btn-secondary h-8 shrink-0 px-2.5 text-caption"
                >
                  {copiedKey === 'saml-acs' ? (
                    <Check className="size-3.5 text-positive" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copiedKey === 'saml-acs' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="src-saml-entity-id" className="ledger-label">
                Provider entity ID (Issuer)
              </label>
              <input
                id="src-saml-entity-id"
                data-testid="src-saml-entity-id"
                type="text"
                required
                placeholder="https://sts.windows.net/<tenant-id>/"
                value={srcSamlEntityId}
                onChange={(e) => setSrcSamlEntityId(e.target.value)}
                className="ledger-input font-code"
              />
            </div>

            <div>
              <label htmlFor="src-saml-sso-url" className="ledger-label">
                Single sign-on URL
              </label>
              <input
                id="src-saml-sso-url"
                data-testid="src-saml-sso-url"
                type="url"
                required
                placeholder="https://idp.company.example.com/app/saml/sso"
                value={srcSamlSsoUrl}
                onChange={(e) => setSrcSamlSsoUrl(e.target.value)}
                className="ledger-input font-code"
              />
            </div>

            <div>
              <label htmlFor="src-saml-certificate-pem" className="ledger-label">
                Signing certificate (PEM)
              </label>
              <textarea
                id="src-saml-certificate-pem"
                data-testid="src-saml-certificate-pem"
                rows={4}
                required
                placeholder={'-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----'}
                value={srcSamlCertificatePem}
                onChange={(e) => setSrcSamlCertificatePem(e.target.value)}
                className="ledger-input font-code text-caption"
              />
            </div>
          </div>
        ) : null}

        {!isStandaloneProvider(srcProvider) && srcProvider !== 'saml_sso' ? (
          <div>
            <label htmlFor="src-client-secret-ref" className="ledger-label">
              Client secret reference (optional)
            </label>
            <input
              id="src-client-secret-ref"
              data-testid="src-client-secret-ref"
              type="text"
              placeholder="projects/<project>/secrets/<secret>/versions/latest"
              value={srcClientSecretRef}
              onChange={(e) => setSrcClientSecretRef(e.target.value)}
              className="ledger-input font-code"
            />
            <p className="ledger-hint">
              Secret Manager path for this source. Leave blank to use the default deployment secret.
            </p>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="src-allowed-domains" className="ledger-label">
              Allowed email domains (optional)
            </label>
            <input
              id="src-allowed-domains"
              type="text"
              placeholder="company.com, corp.example.com"
              value={srcAllowedDomains}
              onChange={(e) => setSrcAllowedDomains(e.target.value)}
              className="ledger-input font-code"
            />
          </div>
          <div>
            <label htmlFor="src-sync-interval" className="ledger-label">
              Sync interval (minutes)
            </label>
            <input
              id="src-sync-interval"
              type="number"
              min={5}
              max={1440}
              value={srcSyncInterval}
              onChange={(e) => setSrcSyncInterval(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="space-y-2.5 border-t border-line pt-3 text-body">
          <label className="flex items-center gap-2.5 text-ink">
            <input
              type="checkbox"
              checked={srcIsPrimary}
              onChange={(e) => setSrcIsPrimary(e.target.checked)}
              className="size-4 accent-plot"
            />
            Set as primary sign-in source
          </label>

          {!isStandaloneProvider(srcProvider) ? (
            <>
              <label className="flex items-center gap-2.5 text-ink">
                <input
                  type="checkbox"
                  checked={srcAutoOffboard}
                  onChange={(e) => setSrcAutoOffboard(e.target.checked)}
                  className="size-4 accent-plot"
                />
                Automatically offboard people and revoke keys when removed in the provider
              </label>

              <label className="flex items-start gap-2.5 text-ink">
                <input
                  type="checkbox"
                  data-testid="src-scim-enabled"
                  checked={srcScimEnabled}
                  onChange={(e) => setSrcScimEnabled(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 accent-plot"
                />
                <span>
                  Allow this provider to add and remove people through SCIM
                  <span
                    data-testid="src-scim-address"
                    className="mt-0.5 block text-small text-muted"
                  >
                    {scimBaseUrl ? `SCIM address: ${scimBaseUrl}` : SCIM_UNREACHABLE_TEXT}
                  </span>
                </span>
              </label>
            </>
          ) : null}
        </div>
      </form>
    </SlideOverDrawer>
  );
}
