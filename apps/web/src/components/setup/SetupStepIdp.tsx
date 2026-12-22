import React, { useState } from 'react';
import type {
  AuthMode,
  DeploymentProfile,
  IdpLiveTestResponse,
  IdpProvider,
  OnboardingStatusResponse,
  OnboardingTestIdpResponse,
} from '@agy/shared';
import { Check, CheckCircle2, Copy, RefreshCw, XCircle } from 'lucide-react';
import { formatSyncModeLabel } from '../../utils/format';
import { IdpLiveTestChecklist } from '../identity/IdpLiveTestChecklist';
import { StatusTag } from '../StatusTag';
import { getIdpIncompatibilityReason, isStandaloneProvider } from './types';

export interface SetupStepIdpProps {
  status: OnboardingStatusResponse | null;
  currentAuthMode: AuthMode | undefined;
  deploymentProfile: DeploymentProfile;
  setDeploymentProfile: (val: DeploymentProfile) => void;
  onApplyThaiIdPreset: () => void;
  activeProvider: IdpProvider;
  setActiveProvider: (val: IdpProvider) => void;
  gcpDomain: string;
  setGcpDomain: (val: string) => void;
  gcpCustomerId: string;
  setGcpCustomerId: (val: string) => void;
  gcpClientId: string;
  setGcpClientId: (val: string) => void;
  entraTenantId: string;
  setEntraTenantId: (val: string) => void;
  entraClientId: string;
  setEntraClientId: (val: string) => void;
  entraIssuerUrl: string;
  setEntraIssuerUrl: (val: string) => void;
  oidcIssuerUrl: string;
  setOidcIssuerUrl: (val: string) => void;
  oidcClientId: string;
  setOidcClientId: (val: string) => void;
  oidcGroupsClaim: string;
  setOidcGroupsClaim: (val: string) => void;
  oidcScopes: string;
  setOidcScopes: (val: string) => void;
  oidcAcrValues: string;
  setOidcAcrValues: (val: string) => void;
  oidcCitizenIdClaim: string;
  setOidcCitizenIdClaim: (val: string) => void;
  allowLocalSelfRegistration: boolean;
  setAllowLocalSelfRegistration: (val: boolean) => void;
  syncIntervalMinutes: string;
  setSyncIntervalMinutes: (val: string) => void;
  autoOffboardEnabled: boolean;
  setAutoOffboardEnabled: (val: boolean) => void;
  serviceAccountEmail: string | null;
  oidcRedirectUri: string;
  testingIdp: boolean;
  idpTestResult: OnboardingTestIdpResponse | null;
  onClearTestResult: () => void;
  onTestIdp: () => void;
  savingStep1: boolean;
  onSave: (e: React.FormEvent) => void;
}

const PROVIDER_OPTIONS: ReadonlyArray<{
  id: IdpProvider;
  title: string;
  note: string;
  desc: string;
}> = [
  {
    id: 'gcp_cloud_identity',
    title: 'Google Cloud Identity / Workspace',
    note: 'Google sign-in and Groups sync',
    desc: 'Sign in with corporate Google accounts and sync Google Groups automatically.',
  },
  {
    id: 'entra_id',
    title: 'Microsoft Entra ID',
    note: 'OIDC sign-in and Microsoft Graph',
    desc: 'Browser single sign-on with automated security group sync from Entra ID.',
  },
  {
    id: 'generic_oidc',
    title: 'Other OIDC provider (Okta, Ping, ThaID)',
    note: 'Standard OIDC with group claims',
    desc: 'Connect any standards-compliant OIDC provider including national digital IDs.',
  },
  {
    id: 'standalone_local',
    title: 'Local accounts (no identity provider)',
    note: 'Email and password',
    desc: 'Create and manage accounts directly in this console with encrypted passwords.',
  },
];

export function SetupStepIdp({
  status,
  currentAuthMode,
  deploymentProfile,
  setDeploymentProfile,
  onApplyThaiIdPreset,
  activeProvider,
  setActiveProvider,
  gcpDomain,
  setGcpDomain,
  gcpCustomerId,
  setGcpCustomerId,
  gcpClientId,
  setGcpClientId,
  entraTenantId,
  setEntraTenantId,
  entraClientId,
  setEntraClientId,
  entraIssuerUrl,
  setEntraIssuerUrl,
  oidcIssuerUrl,
  setOidcIssuerUrl,
  oidcClientId,
  setOidcClientId,
  oidcGroupsClaim,
  setOidcGroupsClaim,
  oidcScopes,
  setOidcScopes,
  oidcAcrValues,
  setOidcAcrValues,
  oidcCitizenIdClaim,
  setOidcCitizenIdClaim,
  allowLocalSelfRegistration,
  setAllowLocalSelfRegistration,
  syncIntervalMinutes,
  setSyncIntervalMinutes,
  autoOffboardEnabled,
  setAutoOffboardEnabled,
  serviceAccountEmail,
  oidcRedirectUri,
  testingIdp,
  idpTestResult,
  onClearTestResult,
  onTestIdp,
  savingStep1,
  onSave,
}: SetupStepIdpProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const isStandalone = isStandaloneProvider(activeProvider);

  function copyValue(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
  }

  return (
    <form onSubmit={onSave} data-testid="onboarding-step-1" className="space-y-8">
      {/* Deployment profile */}
      <section className="space-y-3 border-t border-line pt-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="text-lead font-semibold text-ink">Deployment type</h3>
            <p className="mt-0.5 text-small text-muted">
              Choose whether this workspace serves corporate teams or a public citizen program.
            </p>
          </div>
          <button
            type="button"
            id="btn-onboarding-thaid-preset"
            data-testid="btn-onboarding-thaid-preset"
            onClick={onApplyThaiIdPreset}
            className="ledger-btn-secondary"
          >
            Apply ThaID preset
          </button>
        </div>

        <div
          role="radiogroup"
          aria-label="Deployment profile selection"
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          <button
            type="button"
            id="onboarding-profile-enterprise"
            data-testid="onboarding-profile-enterprise"
            role="radio"
            aria-checked={deploymentProfile === 'enterprise'}
            onClick={() => setDeploymentProfile('enterprise')}
            className={`rounded-xl border p-4 text-left transition-colors ${
              deploymentProfile === 'enterprise'
                ? 'border-plot bg-accent-subtle text-ink'
                : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Enterprise organization</p>
            <p className="mt-1 text-small text-mid">
              Corporate teams using Workspace, Entra ID, Okta, or local accounts with organization,
              unit, and team budgets.
            </p>
          </button>

          <button
            type="button"
            id="onboarding-profile-gov-citizen"
            data-testid="onboarding-profile-gov-citizen"
            role="radio"
            aria-checked={deploymentProfile === 'government_citizen'}
            onClick={onApplyThaiIdPreset}
            className={`rounded-xl border p-4 text-left transition-colors ${
              deploymentProfile === 'government_citizen'
                ? 'border-plot bg-accent-subtle text-ink'
                : 'border-line bg-card hover:bg-surface-hover'
            }`}
          >
            <p className="text-body font-semibold text-ink">Government or citizen program (ThaID)</p>
            <p className="mt-1 text-small text-mid">
              National digital ID preset with citizen grant deduplication and personal static keys
              permanently turned off.
            </p>
          </button>
        </div>
      </section>

      {/* Identity provider */}
      <section className="space-y-4 border-t border-line pt-6">
        <div>
          <h3 className="text-lead font-semibold text-ink">Identity provider</h3>
          <p className="mt-0.5 text-small text-muted">
            People sign in here and connect directly to the gateway without individual cloud IAM
            roles.
          </p>
        </div>

        <div
          role="radiogroup"
          aria-label="Identity provider selection"
          className="grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          {PROVIDER_OPTIONS.map((opt) => {
            const selected =
              opt.id === 'standalone_local'
                ? isStandaloneProvider(activeProvider)
                : activeProvider === opt.id;
            const incompatReason = getIdpIncompatibilityReason(currentAuthMode, opt.id);
            const isDisabled = Boolean(incompatReason);
            return (
              <button
                key={opt.id}
                type="button"
                id={`onboarding-provider-${opt.id}`}
                data-testid={`onboarding-provider-${opt.id}`}
                role="radio"
                aria-checked={selected}
                disabled={isDisabled}
                aria-disabled={isDisabled}
                onClick={() => {
                  if (isDisabled) return;
                  setActiveProvider(opt.id);
                  onClearTestResult();
                }}
                className={`rounded-xl border p-4 text-left transition-colors ${
                  isDisabled
                    ? 'cursor-not-allowed border-line bg-well/60 opacity-60'
                    : selected
                      ? 'border-plot bg-accent-subtle'
                      : 'border-line bg-card hover:bg-surface-hover'
                }`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-body font-semibold text-ink">{opt.title}</span>
                  <span className="text-caption text-muted">
                    {isDisabled ? 'Unavailable' : opt.note}
                  </span>
                </div>
                <p className="mt-1 text-small text-mid">{opt.desc}</p>
                {incompatReason ? (
                  <p
                    data-testid={`onboarding-provider-disabled-${opt.id}`}
                    className="mt-2 text-caption font-medium text-status-alert"
                  >
                    {incompatReason}
                  </p>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Provider-specific fields */}
        {activeProvider === 'gcp_cloud_identity' ? (
          <div className="space-y-4 rounded-xl border border-line bg-paper p-5">
            <div className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-2">
              <div>
                <label htmlFor="onboarding-gcp-domain" className="ledger-label">
                  Workspace domain
                </label>
                <input
                  id="onboarding-gcp-domain"
                  data-testid="onboarding-gcp-domain"
                  type="text"
                  placeholder="company.example.com"
                  value={gcpDomain}
                  onChange={(e) => setGcpDomain(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Primary Google Workspace or Cloud Identity domain.</p>
              </div>
              <div>
                <label htmlFor="onboarding-gcp-customer-id" className="ledger-label">
                  Directory customer ID
                </label>
                <input
                  id="onboarding-gcp-customer-id"
                  data-testid="onboarding-gcp-customer-id"
                  type="text"
                  placeholder="C01234567"
                  value={gcpCustomerId}
                  onChange={(e) => setGcpCustomerId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Found in Google Admin Console under Account settings.</p>
              </div>
              <div>
                <label htmlFor="onboarding-gcp-client-id" className="ledger-label">
                  OAuth client ID (optional)
                </label>
                <input
                  id="onboarding-gcp-client-id"
                  data-testid="onboarding-gcp-client-id"
                  type="text"
                  placeholder="123456789012-abc.apps.googleusercontent.com"
                  value={gcpClientId}
                  onChange={(e) => setGcpClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Needed only for direct browser OIDC sign-in, not IAP.</p>
              </div>
              <div>
                <label htmlFor="onboarding-sync-interval" className="ledger-label">
                  Sync interval (minutes)
                </label>
                <input
                  id="onboarding-sync-interval"
                  type="number"
                  min="5"
                  max="1440"
                  value={syncIntervalMinutes}
                  onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">How often to check directory groups (5 to 1,440 min).</p>
              </div>
            </div>

            <div className="space-y-1.5 border-t border-line pt-4 text-small">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">
                  Service account for Google Groups sync
                </span>
                {serviceAccountEmail ? (
                  <button
                    type="button"
                    data-testid="btn-copy-sa-email"
                    onClick={() => copyValue('sa', serviceAccountEmail)}
                    className="inline-flex items-center gap-1 text-caption font-medium text-plot hover:underline"
                  >
                    {copiedId === 'sa' ? (
                      <Check className="size-3.5 text-positive" aria-hidden="true" />
                    ) : (
                      <Copy className="size-3.5" aria-hidden="true" />
                    )}
                    {copiedId === 'sa' ? 'Copied' : 'Copy email'}
                  </button>
                ) : null}
              </div>
              <code
                data-testid="onboarding-sa-email"
                className="block truncate rounded border border-line bg-card px-2.5 py-1.5 text-caption text-ink"
              >
                {serviceAccountEmail ?? 'Detected automatically on Cloud Run'}
              </code>
              <p className="text-caption text-mid">
                Grant the <strong className="font-medium text-ink">Groups Reader</strong> role to
                this service account in Google Admin Console to discover and sync groups.
              </p>
            </div>
          </div>
        ) : activeProvider === 'entra_id' ? (
          <div className="space-y-4 rounded-xl border border-line bg-paper p-5">
            <div className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-2">
              <div>
                <label htmlFor="onboarding-entra-tenant" className="ledger-label">
                  Entra tenant ID
                </label>
                <input
                  id="onboarding-entra-tenant"
                  data-testid="onboarding-entra-tenant"
                  type="text"
                  placeholder="00000000-0000-0000-0000-000000000000"
                  value={entraTenantId}
                  onChange={(e) => setEntraTenantId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-entra-client" className="ledger-label">
                  Application client ID
                </label>
                <input
                  id="onboarding-entra-client"
                  data-testid="onboarding-entra-client"
                  type="text"
                  placeholder="11111111-1111-1111-1111-111111111111"
                  value={entraClientId}
                  onChange={(e) => setEntraClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-entra-issuer" className="ledger-label">
                  OIDC issuer URL
                </label>
                <input
                  id="onboarding-entra-issuer"
                  data-testid="onboarding-entra-issuer"
                  type="url"
                  placeholder="https://login.microsoftonline.com/<tenant-id>/v2.0"
                  value={entraIssuerUrl}
                  onChange={(e) => setEntraIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-sync-interval-entra" className="ledger-label">
                  Sync interval (minutes)
                </label>
                <input
                  id="onboarding-sync-interval-entra"
                  type="number"
                  min="5"
                  max="1440"
                  value={syncIntervalMinutes}
                  onChange={(e) => setSyncIntervalMinutes(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            <div className="space-y-1.5 border-t border-line pt-4 text-small">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">OIDC redirect URI</span>
                <button
                  type="button"
                  data-testid="btn-copy-redirect-uri"
                  onClick={() => copyValue('redirect', oidcRedirectUri)}
                  className="inline-flex items-center gap-1 text-caption font-medium text-plot hover:underline"
                >
                  {copiedId === 'redirect' ? (
                    <Check className="size-3.5 text-positive" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copiedId === 'redirect' ? 'Copied' : 'Copy URI'}
                </button>
              </div>
              <code
                data-testid="onboarding-redirect-uri"
                className="block truncate rounded border border-line bg-card px-2.5 py-1.5 text-caption text-ink"
              >
                {oidcRedirectUri}
              </code>
              <p className="text-caption text-mid">
                Grant Microsoft Graph application permissions <code>GroupMember.Read.All</code> and{' '}
                <code>User.Read.All</code> for directory sync.
              </p>
            </div>
          </div>
        ) : activeProvider === 'generic_oidc' ? (
          <div className="space-y-4 rounded-xl border border-line bg-paper p-5">
            <div className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label htmlFor="onboarding-oidc-issuer" className="ledger-label">
                  OIDC issuer URL
                </label>
                <input
                  id="onboarding-oidc-issuer"
                  data-testid="onboarding-oidc-issuer"
                  type="url"
                  placeholder="https://idp.company.example.com/oauth2/default"
                  value={oidcIssuerUrl}
                  onChange={(e) => setOidcIssuerUrl(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-oidc-client-id" className="ledger-label">
                  Client ID
                </label>
                <input
                  id="onboarding-oidc-client-id"
                  data-testid="onboarding-oidc-client-id"
                  type="text"
                  placeholder="0oa1bcdef234567890"
                  value={oidcClientId}
                  onChange={(e) => setOidcClientId(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-oidc-groups-claim" className="ledger-label">
                  Groups claim name
                </label>
                <input
                  id="onboarding-oidc-groups-claim"
                  data-testid="onboarding-oidc-groups-claim"
                  type="text"
                  placeholder="groups"
                  value={oidcGroupsClaim}
                  onChange={(e) => setOidcGroupsClaim(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-oidc-scopes" className="ledger-label">
                  OIDC scopes
                </label>
                <input
                  id="onboarding-oidc-scopes"
                  data-testid="onboarding-oidc-scopes"
                  type="text"
                  placeholder="openid email profile"
                  value={oidcScopes}
                  onChange={(e) => setOidcScopes(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="onboarding-oidc-citizen-claim" className="ledger-label">
                  Citizen ID claim (optional)
                </label>
                <input
                  id="onboarding-oidc-citizen-claim"
                  data-testid="onboarding-oidc-citizen-claim"
                  type="text"
                  placeholder="pid"
                  value={oidcCitizenIdClaim}
                  onChange={(e) => setOidcCitizenIdClaim(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div className="md:col-span-2">
                <label htmlFor="onboarding-oidc-acr" className="ledger-label">
                  ACR values (optional)
                </label>
                <input
                  id="onboarding-oidc-acr"
                  data-testid="onboarding-oidc-acr"
                  type="text"
                  placeholder="e.g. ial2.3"
                  value={oidcAcrValues}
                  onChange={(e) => setOidcAcrValues(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            <div className="space-y-1.5 border-t border-line pt-4 text-small">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">OIDC redirect URI</span>
                <button
                  type="button"
                  data-testid="btn-copy-redirect-uri"
                  onClick={() => copyValue('redirect', oidcRedirectUri)}
                  className="inline-flex items-center gap-1 text-caption font-medium text-plot hover:underline"
                >
                  {copiedId === 'redirect' ? (
                    <Check className="size-3.5 text-positive" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copiedId === 'redirect' ? 'Copied' : 'Copy URI'}
                </button>
              </div>
              <code
                data-testid="onboarding-redirect-uri"
                className="block truncate rounded border border-line bg-card px-2.5 py-1.5 text-caption text-ink"
              >
                {oidcRedirectUri}
              </code>
            </div>
          </div>
        ) : (
          <div className="space-y-3 rounded-xl border border-line bg-paper p-5 text-small">
            <label className="flex items-center gap-2.5 font-medium text-ink">
              <input
                id="onboarding-allow-local-reg"
                data-testid="onboarding-allow-local-reg"
                type="checkbox"
                checked={allowLocalSelfRegistration}
                onChange={(e) => setAllowLocalSelfRegistration(e.target.checked)}
                className="size-4 accent-plot"
              />
              Allow developers to create their own accounts on the sign-in screen
            </label>
            <p className="text-mid">
              When turned off, only accounts created by an administrator can sign in.
              {status?.capabilities?.selfServeAllowedDomains?.length
                ? ` Allowed domains: ${status.capabilities.selfServeAllowedDomains.map((d) => `@${d}`).join(', ')}.`
                : ''}
            </p>
          </div>
        )}

        {/* Auto-offboard + Live connection test */}
        <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
          {!isStandalone ? (
            <label className="flex items-center gap-2.5 text-body text-ink">
              <input
                id="onboarding-auto-offboard"
                data-testid="onboarding-auto-offboard"
                type="checkbox"
                checked={autoOffboardEnabled}
                onChange={(e) => setAutoOffboardEnabled(e.target.checked)}
                className="size-4 accent-plot"
              />
              Automatically disable access when someone leaves your directory
            </label>
          ) : (
            <p className="text-small text-muted">
              Local accounts can be suspended or removed anytime from People.
            </p>
          )}

          <button
            type="button"
            id="btn-onboarding-test-idp"
            data-testid="btn-onboarding-test-idp"
            disabled={testingIdp}
            onClick={onTestIdp}
            className="ledger-btn-secondary"
          >
            <RefreshCw
              className={`size-3.5 ${testingIdp ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {testingIdp ? 'Checking connection…' : 'Test connection and discover groups'}
          </button>
        </div>

        {/* Live test output */}
        {testingIdp || (idpTestResult?.checks && idpTestResult.checks.length > 0) ? (
          <div data-testid="onboarding-idp-test-result">
            <IdpLiveTestChecklist
              result={
                idpTestResult?.checks && idpTestResult.checks.length > 0
                  ? ({
                      ...idpTestResult,
                      overallStatus:
                        idpTestResult.overallStatus ?? (idpTestResult.ok ? 'passed' : 'failed'),
                      canApply: idpTestResult.canApply ?? idpTestResult.ok,
                      testedAt: idpTestResult.testedAt ?? new Date().toISOString(),
                      totalLatencyMs: idpTestResult.totalLatencyMs ?? 0,
                      checks: idpTestResult.checks,
                      userPreview: idpTestResult.userPreview ?? null,
                    } satisfies IdpLiveTestResponse)
                  : null
              }
              loading={testingIdp}
              onRerun={onTestIdp}
            />
          </div>
        ) : idpTestResult ? (
          <div
            data-testid="onboarding-idp-test-result"
            className={`space-y-2 rounded-xl border px-4 py-3.5 text-small ${
              idpTestResult.ok
                ? 'border-status-healthy-border bg-positive-soft text-ink'
                : 'border-status-blocked-border bg-status-blocked-bg text-ink'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className={`inline-flex items-center gap-2 font-semibold ${
                  idpTestResult.ok ? 'text-positive' : 'text-status-blocked'
                }`}
              >
                {idpTestResult.ok ? (
                  <CheckCircle2 className="size-4" aria-hidden="true" />
                ) : (
                  <XCircle className="size-4" aria-hidden="true" />
                )}
                {idpTestResult.ok ? 'Connection check passed' : 'Connection check failed'}
              </span>
              {idpTestResult.directorySyncMode ? (
                <StatusTag
                  label={formatSyncModeLabel(idpTestResult.directorySyncMode)}
                  tone={
                    idpTestResult.directorySyncMode === 'directory_api_live'
                      ? 'healthy'
                      : idpTestResult.directorySyncMode === 'jit_claims_only'
                        ? 'alert'
                        : 'neutral'
                  }
                />
              ) : null}
            </div>
            <p className="text-ink">{idpTestResult.message}</p>
            {idpTestResult.directorySyncMessage ? (
              <p
                data-testid="onboarding-directory-sync-msg"
                className="text-caption text-mid"
              >
                {idpTestResult.directorySyncMessage}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <div className="flex items-center justify-end border-t border-line pt-5">
        <button
          type="submit"
          id="btn-onboarding-save-step1"
          data-testid="btn-onboarding-save-step1"
          disabled={savingStep1}
          className="ledger-btn-primary px-5 py-2.5 text-body"
        >
          {savingStep1 ? 'Saving…' : 'Save and continue'}
        </button>
      </div>
    </form>
  );
}
