import React, { useEffect, useRef, useState } from 'react';
import type {
  OpsCapabilities,
  PartnerFederationConfig,
  PartnerLiveTestResponse,
  PartnerVerificationMethod,
} from '@agy/shared';
import {
  Check,
  CheckCircle2,
  Code,
  Copy,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  createPartnerConfig,
  deletePartnerConfig,
  testPartnerConnection,
  updatePartnerConfig,
} from '../../api/client';
import { EmptyState } from '../PageState';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { formatCurrency } from '../../utils/format';

export interface PartnerTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount?: number;
}

export interface PartnerFederationTabProps {
  partners: PartnerFederationConfig[];
  allTeamsFlat: PartnerTeamOption[];
  defaultTeamId?: string | null;
  canManagePartners: boolean;
  capabilities?: OpsCapabilities | null;
  onRefresh: () => Promise<void>;
}

function verificationMethodLabel(method: PartnerVerificationMethod): string {
  switch (method) {
    case 'jwks_url':
      return 'JWKS URL';
    case 'public_key_pem':
      return 'Public Key PEM';
    case 'hmac_secret':
      return 'HMAC Secret';
  }
}

export function PartnerFederationTab({
  partners,
  allTeamsFlat,
  defaultTeamId = null,
  canManagePartners,
  capabilities = null,
  onRefresh,
}: PartnerFederationTabProps) {
  const { pushToast } = useToast();

  // On-demand integration snippet drawer state
  const [snippetPartnerId, setSnippetPartnerId] = useState<string | null>(null);
  const [snippetTab, setSnippetTab] = useState<'handoff' | 'sso'>('handoff');
  const [copiedPartnerSnippet, setCopiedPartnerSnippet] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  // Add / Edit Partner Drawer state
  const [partnerDrawerOpen, setPartnerDrawerOpen] = useState(false);
  const [editingPartner, setEditingPartner] = useState<PartnerFederationConfig | null>(null);
  const [partnerIdInput, setPartnerIdInput] = useState('');
  const [partnerName, setPartnerName] = useState('');
  const [partnerEnabled, setPartnerEnabled] = useState(true);
  const [partnerIssuer, setPartnerIssuer] = useState('');
  const [partnerAudience, setPartnerAudience] = useState('agy-budget-gateway');
  const [partnerVerificationMethod, setPartnerVerificationMethod] =
    useState<PartnerVerificationMethod>('jwks_url');
  const [partnerJwksUrl, setPartnerJwksUrl] = useState('');
  const [partnerPublicKeyPem, setPartnerPublicKeyPem] = useState('');
  const [partnerSecretEnvVar, setPartnerSecretEnvVar] = useState('');
  const [partnerCitizenIdClaim, setPartnerCitizenIdClaim] = useState('pid');
  const [partnerEmailDomainFallback, setPartnerEmailDomainFallback] =
    useState('citizen.gov.local');
  const [partnerDefaultTeamId, setPartnerDefaultTeamId] = useState('');
  const [partnerAllowedTeamIds, setPartnerAllowedTeamIds] = useState<string[]>([]);
  const [partnerAllowAutoProvision, setPartnerAllowAutoProvision] = useState(true);
  const [partnerMonthlyUsd, setPartnerMonthlyUsd] = useState('10');
  const [partnerDailyUsd, setPartnerDailyUsd] = useState('2');
  const [partnerMaxParallel, setPartnerMaxParallel] = useState('2');
  const [savingPartner, setSavingPartner] = useState(false);
  const [partnerError, setPartnerError] = useState<string | null>(null);

  // Live Partner Connection Test state (inside drawer before saving)
  const [testingPartner, setTestingPartner] = useState(false);
  const [partnerTestResult, setPartnerTestResult] = useState<PartnerLiveTestResponse | null>(null);
  const [partnerTestError, setPartnerTestError] = useState<string | null>(null);
  const [partnerTestStale, setPartnerTestStale] = useState(false);

  // Inline delete confirm state
  const [confirmDeletePartnerId, setConfirmDeletePartnerId] = useState<string | null>(null);
  const [deletingPartnerId, setDeletingPartnerId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const snippetPartner = snippetPartnerId
    ? (partners.find((p) => p.partnerId === snippetPartnerId) ?? null)
    : null;

  const cpBase = (
    capabilities?.setupBaseUrl?.replace(/\/api\/v1\/setup\/?$/, '') ||
    (typeof window !== 'undefined' ? window.location.origin : 'https://ai-portal.agency.go.th')
  ).replace(/\/+$/, '');

  function markTestStale() {
    if (partnerTestResult || partnerTestError) {
      setPartnerTestStale(true);
    }
  }

  function openPartnerDrawer(existing?: PartnerFederationConfig) {
    setPartnerError(null);
    setPartnerTestResult(null);
    setPartnerTestError(null);
    setPartnerTestStale(false);

    if (existing) {
      setEditingPartner(existing);
      setPartnerIdInput(existing.partnerId);
      setPartnerName(existing.name);
      setPartnerEnabled(existing.enabled);
      setPartnerIssuer(existing.issuer);
      setPartnerAudience(existing.audience);
      setPartnerVerificationMethod(existing.verificationMethod);
      setPartnerJwksUrl(existing.jwksUrl ?? '');
      setPartnerPublicKeyPem(existing.publicKeyPem ?? '');
      setPartnerSecretEnvVar(existing.secretEnvVar ?? '');
      setPartnerCitizenIdClaim(existing.citizenIdClaim || 'pid');
      setPartnerEmailDomainFallback(existing.emailDomainFallback || 'citizen.gov.local');
      setPartnerDefaultTeamId(existing.defaultTeamId ?? '');
      setPartnerAllowedTeamIds([...(existing.allowedTeamIds ?? [])]);
      setPartnerAllowAutoProvision(existing.allowAutoProvision);
      setPartnerMonthlyUsd(String(existing.defaultMonthlyUsdLimit));
      setPartnerDailyUsd(String(existing.defaultDailyUsdLimit));
      setPartnerMaxParallel(String(existing.maxParallelRequests));
    } else {
      setEditingPartner(null);
      setPartnerIdInput('');
      setPartnerName('');
      setPartnerEnabled(true);
      setPartnerIssuer('');
      setPartnerAudience('agy-budget-gateway');
      setPartnerVerificationMethod('jwks_url');
      setPartnerJwksUrl('');
      setPartnerPublicKeyPem('');
      setPartnerSecretEnvVar('');
      setPartnerCitizenIdClaim('pid');
      setPartnerEmailDomainFallback('citizen.gov.local');
      setPartnerDefaultTeamId(defaultTeamId || allTeamsFlat[0]?.teamId || '');
      setPartnerAllowedTeamIds([]);
      setPartnerAllowAutoProvision(true);
      setPartnerMonthlyUsd('10');
      setPartnerDailyUsd('2');
      setPartnerMaxParallel('2');
    }
    setPartnerDrawerOpen(true);
  }

  function openSnippetDrawer(partner: PartnerFederationConfig) {
    setSnippetPartnerId(partner.partnerId);
    setSnippetTab('handoff');
    setCopiedPartnerSnippet(false);
  }

  async function handleTestPartnerConnection() {
    setPartnerTestError(null);

    if (!partnerIssuer.trim()) {
      setPartnerTestResult(null);
      setPartnerTestError('Enter the JWT Issuer (iss) before testing connection.');
      return;
    }
    if (!partnerAudience.trim()) {
      setPartnerTestResult(null);
      setPartnerTestError('Enter the Expected Audience (aud) before testing connection.');
      return;
    }
    if (partnerVerificationMethod === 'jwks_url' && !partnerJwksUrl.trim()) {
      setPartnerTestResult(null);
      setPartnerTestError('Enter an HTTPS JWKS Endpoint URL before testing.');
      return;
    }
    if (partnerVerificationMethod === 'public_key_pem' && !partnerPublicKeyPem.trim()) {
      setPartnerTestResult(null);
      setPartnerTestError('Paste the Public Key PEM before testing.');
      return;
    }
    if (partnerVerificationMethod === 'hmac_secret' && !partnerSecretEnvVar.trim()) {
      setPartnerTestResult(null);
      setPartnerTestError('Enter the HMAC Secret Reference Key before testing.');
      return;
    }

    setTestingPartner(true);
    try {
      const res = await testPartnerConnection({
        ...(editingPartner
          ? { partnerId: editingPartner.partnerId }
          : partnerIdInput.trim()
            ? { partnerId: partnerIdInput.trim() }
            : {}),
        issuer: partnerIssuer.trim(),
        audience: partnerAudience.trim() || 'agy-budget-gateway',
        verificationMethod: partnerVerificationMethod,
        jwksUrl: partnerVerificationMethod === 'jwks_url' ? partnerJwksUrl.trim() : null,
        publicKeyPem:
          partnerVerificationMethod === 'public_key_pem' ? partnerPublicKeyPem.trim() : null,
        secretEnvVar:
          partnerVerificationMethod === 'hmac_secret' ? partnerSecretEnvVar.trim() : null,
      });
      setPartnerTestResult(res);
      setPartnerTestStale(false);
    } catch (err) {
      setPartnerTestResult(null);
      setPartnerTestStale(false);
      setPartnerTestError(
        err instanceof Error ? err.message : 'Unable to verify partner signature endpoint',
      );
    } finally {
      setTestingPartner(false);
    }
  }

  async function handleSavePartner(e: React.FormEvent) {
    e.preventDefault();
    setPartnerError(null);

    if (partnerVerificationMethod === 'jwks_url' && !partnerJwksUrl.trim()) {
      setPartnerError('HTTPS JWKS URL is required when Verification Method is JWKS URL.');
      return;
    }
    if (partnerVerificationMethod === 'public_key_pem' && !partnerPublicKeyPem.trim()) {
      setPartnerError('Public Key PEM is required when Verification Method is Public Key PEM.');
      return;
    }
    if (partnerVerificationMethod === 'hmac_secret' && !partnerSecretEnvVar.trim()) {
      setPartnerError('Secret Env Var name is required when Verification Method is HMAC Secret.');
      return;
    }

    const monthlyLimit = Math.max(0, Number(partnerMonthlyUsd) || 0);
    const dailyLimit = Math.max(0, Number(partnerDailyUsd) || 0);
    const maxParallel = Math.max(1, Math.min(1000, Math.round(Number(partnerMaxParallel) || 2)));

    setSavingPartner(true);
    try {
      const commonFields = {
        name: partnerName.trim(),
        enabled: partnerEnabled,
        issuer: partnerIssuer.trim(),
        audience: partnerAudience.trim() || 'agy-budget-gateway',
        verificationMethod: partnerVerificationMethod,
        jwksUrl: partnerVerificationMethod === 'jwks_url' ? partnerJwksUrl.trim() : null,
        publicKeyPem:
          partnerVerificationMethod === 'public_key_pem' ? partnerPublicKeyPem.trim() : null,
        secretEnvVar:
          partnerVerificationMethod === 'hmac_secret' ? partnerSecretEnvVar.trim() : null,
        citizenIdClaim: partnerCitizenIdClaim.trim() || 'pid',
        emailDomainFallback: partnerEmailDomainFallback.trim() || 'citizen.gov.local',
        defaultTeamId: partnerDefaultTeamId.trim() || null,
        allowedTeamIds: partnerAllowedTeamIds,
        allowAutoProvision: partnerAllowAutoProvision,
        defaultMonthlyUsdLimit: monthlyLimit,
        defaultDailyUsdLimit: dailyLimit,
        maxParallelRequests: maxParallel,
      };

      const saved = editingPartner
        ? await updatePartnerConfig(editingPartner.partnerId, commonFields)
        : await createPartnerConfig({
            ...(partnerIdInput.trim() ? { partnerId: partnerIdInput.trim() } : {}),
            ...commonFields,
          });

      setPartnerDrawerOpen(false);
      pushToast({
        variant: 'success',
        title: editingPartner
          ? `Updated partner "${saved.name}"`
          : `Added trusted partner "${saved.name}"`,
        description: `Issuer ${saved.issuer} (${verificationMethodLabel(saved.verificationMethod)}) is ready for seamless handoff.`,
      });
      await onRefresh();
    } catch (err) {
      setPartnerError(err instanceof Error ? err.message : 'Unable to save partner federation');
    } finally {
      setSavingPartner(false);
    }
  }

  async function handleDeletePartner(partner: PartnerFederationConfig) {
    setDeletingPartnerId(partner.partnerId);
    try {
      await deletePartnerConfig(partner.partnerId);
      setConfirmDeletePartnerId(null);
      if (snippetPartnerId === partner.partnerId) {
        setSnippetPartnerId(null);
      }
      pushToast({
        variant: 'info',
        title: `Removed trusted partner "${partner.name}"`,
      });
      await onRefresh();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete partner federation',
      });
    } finally {
      setDeletingPartnerId(null);
    }
  }

  function buildSnippets(partner: PartnerFederationConfig): {
    handoffSnippet: string;
    ssoRedirectSnippet: string;
  } {
    const handoffSnippet = `// 1. Agency backend signs a short-lived JWT (exp - iat <= 300s, unique jti)
//    after verifying the citizen via ThaID (zero second ThaID login):
// Payload: {
//   "iss": "${partner.issuer}",
//   "aud": "${partner.audience}",
//   "iat": <unix_now>, "exp": <unix_now + 120>, "jti": "<uuid-v4>",
//   "${partner.citizenIdClaim}": "<citizen-pid>", "name": "<citizen-name>", "email": "<optional-email>"
// }

// 2. Agency backend calls Control Plane backchannel handoff (server-to-server):
const res = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${partner.partnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await res.json();
// Returns: {
//   bootstrapCode, expiresAt, primaryDistributionChannel, pipeToShellAllowed,
//   deepLinks: { antigravityIde, desktopApp },
//   downloads: { vsixUrl, macosPkgUrl, windowsMsiUrl, linuxDebUrl, linuxRpmUrl, checksumsUrl, manifestUrl },
//   ssoLaunchUrl, // Safe 60s single-use opaque ?code=sso_... redirect URL (zero JWT in URL)
//   ssoCode
// }

// 3. Render 1-click zero-terminal buttons in your citizen portal:
//    Primary: <a href={handoff.deepLinks.antigravityIde}>Open in Antigravity</a>
//    Desktop: <a href={handoff.deepLinks.desktopApp}>Connect Desktop App</a>
//    Open My Workspace: <a href={handoff.ssoLaunchUrl}>Open AI Quota Portal</a>
//    First-time install (.vsix): <a href={handoff.downloads.vsixUrl}>Download Extension (.vsix)</a>`;

    const ssoRedirectSnippet = `// Safe 2-Step Seamless Browser SSO (ACC-08 — zero JWT / pid in URLs or logs):
// Step 1 (Server-to-server): Call POST /api/v1/auth/partner/handoff with your signed assertion JWT.
const handoffRes = await fetch("${cpBase}/api/v1/auth/partner/handoff", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    partnerId: "${partner.partnerId}",
    assertion: signedPartnerAssertionJwt,
  }),
});
const handoff = await handoffRes.json();

// Step 2 (Browser redirect): Redirect the citizen to handoff.ssoLaunchUrl
// (uses an atomic 60-second single-use opaque ?code=sso_... token — NEVER puts the JWT in a query string):
// Example: ${cpBase}/api/v1/auth/partner/sso?code=<handoff.ssoCode>
return response.redirect(302, handoff.ssoLaunchUrl);

// Optional: append &enrollmentId=<id> to handoff.ssoLaunchUrl to land directly on Device Approval.`;

    return { handoffSnippet, ssoRedirectSnippet };
  }

  const activeSnippetBundle = snippetPartner ? buildSnippets(snippetPartner) : null;
  const activeSnippetText = activeSnippetBundle
    ? snippetTab === 'handoff'
      ? activeSnippetBundle.handoffSnippet
      : activeSnippetBundle.ssoRedirectSnippet
    : '';

  return (
    <>
      <section
        data-testid="partner-federation-section"
        className="ledger-surface overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-plot" strokeWidth={1.75} />
              <h2 className="text-[14.5px] font-semibold text-ink">
                Third-Party Citizen Portal Federation (ThaID Seamless Handoff)
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-mid">
              Trust signed short-lived assertions from an agency&apos;s existing ThaID portal so
              citizens connect Antigravity with 1-click deep links or open My Workspace with zero
              second ThaID login.
            </p>
          </div>
          {canManagePartners ? (
            <button
              type="button"
              id="btn-add-partner"
              data-testid="btn-add-partner"
              onClick={() => openPartnerDrawer()}
              className="ledger-btn-primary"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
              Add Trusted Portal
            </button>
          ) : (
            <StatusTag label="ORG ADMIN TO EDIT" tone="neutral" mono />
          )}
        </div>

        {partners.length === 0 ? (
          <EmptyState
            title="No trusted external citizen portals configured"
            description="Register an existing ThaID or government portal issuer to enable 1-click zero-terminal Antigravity handoff and seamless browser SSO."
            action={
              canManagePartners ? (
                <button
                  type="button"
                  onClick={() => openPartnerDrawer()}
                  className="ledger-btn-primary"
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Add Trusted Portal
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Portal &amp; ID</th>
                  <th className="ledger-th">Issuer &amp; Audience</th>
                  <th className="ledger-th">Verification</th>
                  <th className="ledger-th">Citizen Claim &amp; Cohort</th>
                  <th className="ledger-th">Default Citizen Caps</th>
                  <th className="ledger-th text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {partners.map((p) => {
                  const teamMatch = allTeamsFlat.find((t) => t.teamId === p.defaultTeamId);
                  const isDeleting = confirmDeletePartnerId === p.partnerId;
                  return (
                    <tr
                      key={p.partnerId}
                      data-testid={`partner-row-${p.partnerId}`}
                      className="hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-ink">{p.name}</span>
                          <StatusTag
                            label={p.enabled ? 'ENABLED' : 'DISABLED'}
                            tone={p.enabled ? 'healthy' : 'neutral'}
                            mono
                          />
                        </div>
                        <p className="font-mono-tabular text-[11px] text-muted">{p.partnerId}</p>
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-[11px]">
                        <p className="max-w-[240px] truncate text-ink" title={p.issuer}>
                          {p.issuer}
                        </p>
                        <p className="text-muted">aud: {p.audience}</p>
                      </td>
                      <td className="px-3.5 py-3">
                        <StatusTag
                          label={verificationMethodLabel(p.verificationMethod)}
                          tone="cobalt"
                        />
                        <p
                          className="mt-1 max-w-[200px] truncate font-mono-tabular text-[10.5px] text-muted"
                          title={
                            p.verificationMethod === 'jwks_url'
                              ? (p.jwksUrl ?? '')
                              : p.verificationMethod === 'hmac_secret'
                                ? (p.secretEnvVar ?? '')
                                : 'PEM public key configured'
                          }
                        >
                          {p.verificationMethod === 'jwks_url'
                            ? p.jwksUrl
                            : p.verificationMethod === 'hmac_secret'
                              ? p.secretEnvVar
                              : 'PEM public key configured'}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-[11.5px]">
                        <p className="font-mono-tabular text-ink">
                          claim: <strong>{p.citizenIdClaim}</strong>
                        </p>
                        <p className="text-muted">
                          {teamMatch
                            ? `${teamMatch.name} (${teamMatch.buName})`
                            : 'Default active cohort'}
                        </p>
                        {p.allowedTeamIds && p.allowedTeamIds.length > 0 ? (
                          <p className="mt-0.5 font-mono-tabular text-[10.5px] text-plot">
                            Allowlist: {p.allowedTeamIds.length} cohort team
                            {p.allowedTeamIds.length === 1 ? '' : 's'}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-3.5 py-3 font-mono-tabular text-[11.5px] text-mid whitespace-nowrap">
                        <p className="text-ink">
                          {formatCurrency(p.defaultMonthlyUsdLimit, 2)}/mo ·{' '}
                          {formatCurrency(p.defaultDailyUsdLimit, 2)}/day
                        </p>
                        <p className="text-[10.5px] text-muted">
                          {p.maxParallelRequests} parallel ·{' '}
                          {p.allowAutoProvision ? 'Auto-provision' : 'Existing only'}
                        </p>
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`snippet-partner-${p.partnerId}`}
                            onClick={() => openSnippetDrawer(p)}
                            title="Open integration snippet for this partner"
                            aria-label={`View integration snippet for ${p.name}`}
                            className="rounded-md border border-line bg-card p-1.5 text-mid transition-colors hover:border-plot hover:text-plot"
                          >
                            <Code className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                          {canManagePartners ? (
                            <>
                              <button
                                type="button"
                                data-testid={`edit-partner-${p.partnerId}`}
                                onClick={() => openPartnerDrawer(p)}
                                aria-label={`Edit partner ${p.name}`}
                                className="rounded-md border border-line bg-card p-1.5 text-mid transition-colors hover:border-plot hover:text-ink"
                              >
                                <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                              </button>
                              {isDeleting ? (
                                <div className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    data-testid={`confirm-delete-partner-${p.partnerId}`}
                                    disabled={deletingPartnerId === p.partnerId}
                                    onClick={() => void handleDeletePartner(p)}
                                    className="rounded-md bg-status-blocked px-2 py-1 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                  >
                                    {deletingPartnerId === p.partnerId ? '…' : 'Delete'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeletePartnerId(null)}
                                    className="rounded-md border border-line bg-card px-1.5 py-1 text-[11px] text-mid hover:bg-well"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  data-testid={`delete-partner-${p.partnerId}`}
                                  onClick={() => setConfirmDeletePartnerId(p.partnerId)}
                                  aria-label={`Delete partner ${p.name}`}
                                  className="rounded-md border border-line bg-card p-1.5 text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                >
                                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                </button>
                              )}
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* On-Demand Integration Snippet SlideOverDrawer */}
      <SlideOverDrawer
        open={Boolean(snippetPartner)}
        onClose={() => setSnippetPartnerId(null)}
        title={snippetPartner ? `Integration Snippet — ${snippetPartner.name}` : 'Integration Snippet'}
        subtitle={
          snippetPartner
            ? `Backchannel assertion handoff & 2-step browser SSO for ${snippetPartner.partnerId}`
            : undefined
        }
        widthClass="max-w-2xl"
        testId="partner-snippet-drawer"
        footer={
          <>
            <button
              type="button"
              id="btn-copy-partner-snippet"
              data-testid="btn-copy-partner-snippet"
              disabled={!activeSnippetText}
              onClick={() => {
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  void navigator.clipboard.writeText(activeSnippetText);
                }
                setCopiedPartnerSnippet(true);
                if (copyTimerRef.current !== null) {
                  window.clearTimeout(copyTimerRef.current);
                }
                copyTimerRef.current = window.setTimeout(() => {
                  setCopiedPartnerSnippet(false);
                }, 1800);
              }}
              className="ledger-btn-secondary"
            >
              {copiedPartnerSnippet ? (
                <Check className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
              ) : (
                <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
              {copiedPartnerSnippet ? 'Copied Snippet' : 'Copy Snippet'}
            </button>
            <button
              type="button"
              onClick={() => setSnippetPartnerId(null)}
              className="ledger-btn-primary"
            >
              Done
            </button>
          </>
        }
      >
        {snippetPartner ? (
          <div data-testid="partner-integration-snippet" className="space-y-4">
            <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-line bg-paper p-3.5 text-xs sm:grid-cols-2">
              <div>
                <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  Partner ID &amp; Claim
                </p>
                <p className="mt-0.5 font-mono-tabular text-ink">
                  {snippetPartner.partnerId} ·{' '}
                  <span className="text-mid">{snippetPartner.citizenIdClaim}</span>
                </p>
              </div>
              <div>
                <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  Verification
                </p>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <StatusTag
                    label={verificationMethodLabel(snippetPartner.verificationMethod)}
                    tone="cobalt"
                  />
                  <span className="truncate font-mono-tabular text-[11px] text-mid">
                    aud: {snippetPartner.audience}
                  </span>
                </div>
              </div>
              <div className="sm:col-span-2">
                <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                  JWT Issuer (<code className="font-mono-tabular">iss</code>)
                </p>
                <p className="mt-0.5 break-all font-mono-tabular text-[11.5px] text-ink">
                  {snippetPartner.issuer}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="tablist"
                aria-label="Partner integration snippet mode"
                className="inline-flex rounded-lg border border-line bg-paper p-0.5 text-xs"
              >
                <button
                  type="button"
                  id="partner-snippet-handoff"
                  role="tab"
                  aria-selected={snippetTab === 'handoff'}
                  onClick={() => {
                    setSnippetTab('handoff');
                    setCopiedPartnerSnippet(false);
                  }}
                  className={`rounded-md px-2.5 py-1.5 font-medium transition-colors ${
                    snippetTab === 'handoff'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-mid hover:text-ink'
                  }`}
                >
                  POST /api/v1/auth/partner/handoff
                </button>
                <button
                  type="button"
                  id="partner-snippet-sso"
                  role="tab"
                  aria-selected={snippetTab === 'sso'}
                  onClick={() => {
                    setSnippetTab('sso');
                    setCopiedPartnerSnippet(false);
                  }}
                  className={`rounded-md px-2.5 py-1.5 font-medium transition-colors ${
                    snippetTab === 'sso'
                      ? 'bg-card text-ink shadow-xs'
                      : 'text-mid hover:text-ink'
                  }`}
                >
                  Browser SSO (2-Step ?code=)
                </button>
              </div>
            </div>

            <pre className="overflow-x-auto rounded-xl border border-line bg-paper p-4 font-mono-tabular text-[11.5px] leading-relaxed text-ink">
              {activeSnippetText}
            </pre>
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Add / Edit Trusted Partner Federation Drawer */}
      <SlideOverDrawer
        open={partnerDrawerOpen}
        onClose={() => setPartnerDrawerOpen(false)}
        title={
          editingPartner
            ? `Edit Trusted Portal — ${editingPartner.name}`
            : 'Add Trusted Citizen Portal (ThaID Handoff)'
        }
        subtitle="Configure signature verification, test live connectivity, and set default citizen cohort caps."
        widthClass="max-w-xl"
        testId="partner-federation-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPartnerDrawerOpen(false)}
              className="ledger-btn-secondary"
              disabled={savingPartner}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="partner-federation-form"
              id="partner-submit-btn"
              data-testid="partner-submit-btn"
              className="ledger-btn-primary"
              disabled={savingPartner}
            >
              {savingPartner
                ? 'Saving…'
                : editingPartner
                  ? 'Save Partner Changes'
                  : 'Create Trusted Portal'}
            </button>
          </>
        }
      >
        <form id="partner-federation-form" onSubmit={handleSavePartner} className="space-y-4">
          {partnerError ? (
            <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked">
              {partnerError}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-id-input" className="ledger-label">
                Partner Slug ID {editingPartner ? '(Read-Only)' : '(Optional)'}
              </label>
              <input
                id="partner-id-input"
                data-testid="partner-id-input"
                type="text"
                disabled={Boolean(editingPartner)}
                placeholder="thaid-agency-portal"
                value={partnerIdInput}
                onChange={(e) => setPartnerIdInput(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-name-input" className="ledger-label">
                Portal Display Name
              </label>
              <input
                id="partner-name-input"
                data-testid="partner-name-input"
                type="text"
                required
                placeholder="National Digital Citizen Portal"
                value={partnerName}
                onChange={(e) => setPartnerName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-issuer-input" className="ledger-label">
                JWT Issuer (<code className="font-mono-tabular">iss</code>)
              </label>
              <input
                id="partner-issuer-input"
                data-testid="partner-issuer-input"
                type="text"
                required
                placeholder="https://portal.agency.go.th"
                value={partnerIssuer}
                onChange={(e) => {
                  setPartnerIssuer(e.target.value);
                  markTestStale();
                }}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-audience-input" className="ledger-label">
                Expected Audience (<code className="font-mono-tabular">aud</code>)
              </label>
              <input
                id="partner-audience-input"
                data-testid="partner-audience-input"
                type="text"
                required
                placeholder="agy-budget-gateway"
                value={partnerAudience}
                onChange={(e) => {
                  setPartnerAudience(e.target.value);
                  markTestStale();
                }}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label htmlFor="partner-verification-method" className="ledger-label">
              Signature Verification Method
            </label>
            <select
              id="partner-verification-method"
              data-testid="partner-verification-method"
              value={partnerVerificationMethod}
              onChange={(e) => {
                setPartnerVerificationMethod(e.target.value as PartnerVerificationMethod);
                markTestStale();
              }}
              className="ledger-input"
            >
              <option value="jwks_url">JWKS URL (RS256 / ES256 / EdDSA — Recommended)</option>
              <option value="public_key_pem">Static Public Key PEM (Asymmetric)</option>
              <option value="hmac_secret">HMAC Shared Secret (Env / Secret Manager Ref)</option>
            </select>
          </div>

          {partnerVerificationMethod === 'jwks_url' ? (
            <div>
              <label htmlFor="partner-jwks-url" className="ledger-label">
                HTTPS JWKS Endpoint URL
              </label>
              <input
                id="partner-jwks-url"
                data-testid="partner-jwks-url"
                type="url"
                required
                placeholder="https://portal.agency.go.th/.well-known/jwks.json"
                value={partnerJwksUrl}
                onChange={(e) => {
                  setPartnerJwksUrl(e.target.value);
                  markTestStale();
                }}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Must be a public HTTPS URL (SSRF-guarded).</p>
            </div>
          ) : partnerVerificationMethod === 'public_key_pem' ? (
            <div>
              <label htmlFor="partner-public-key-pem" className="ledger-label">
                Public Key PEM
              </label>
              <textarea
                id="partner-public-key-pem"
                data-testid="partner-public-key-pem"
                rows={4}
                required
                placeholder={'-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'}
                value={partnerPublicKeyPem}
                onChange={(e) => {
                  setPartnerPublicKeyPem(e.target.value);
                  markTestStale();
                }}
                className="ledger-input font-mono-tabular text-[11px]"
              />
            </div>
          ) : (
            <div>
              <label htmlFor="partner-secret-env-var" className="ledger-label">
                HMAC Secret Reference Key
              </label>
              <input
                id="partner-secret-env-var"
                data-testid="partner-secret-env-var"
                type="text"
                required
                placeholder="THAID_PORTAL_HMAC_SECRET"
                value={partnerSecretEnvVar}
                onChange={(e) => {
                  setPartnerSecretEnvVar(e.target.value);
                  markTestStale();
                }}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                Key inside <code className="font-mono-tabular">PARTNER_HMAC_SECRETS_JSON</code> or
                Control Plane environment variable. Raw secrets are never stored in the database.
              </p>
            </div>
          )}

          {/* Live Pre-Save Partner Connection Verification */}
          <div className="rounded-xl border border-line bg-paper p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.75} />
                <div>
                  <p className="text-xs font-semibold text-ink">Live Signature Verification</p>
                  <p className="text-[11px] text-muted">
                    Verify JWKS reachability, PEM parsing, or HMAC secret reference before saving.
                  </p>
                </div>
              </div>
              <button
                type="button"
                id="partner-test-connection-btn"
                data-testid="partner-test-connection-btn"
                disabled={testingPartner || savingPartner}
                onClick={() => void handleTestPartnerConnection()}
                className="ledger-btn-secondary h-8 px-3 text-xs"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${testingPartner ? 'animate-spin' : ''}`}
                  strokeWidth={1.75}
                />
                {testingPartner ? 'Testing…' : 'Test Connection'}
              </button>
            </div>

            {partnerTestError ? (
              <div
                data-testid="partner-test-error"
                className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/50 px-3 py-2.5 text-xs text-status-blocked"
              >
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                <p className="leading-relaxed">{partnerTestError}</p>
              </div>
            ) : null}

            {partnerTestResult ? (
              <div
                data-testid="partner-test-result"
                className={`rounded-lg border px-3 py-2.5 text-xs space-y-2 ${
                  partnerTestResult.ok
                    ? 'border-status-healthy-border bg-positive-soft/55'
                    : 'border-status-blocked-border bg-status-blocked-bg/50'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {partnerTestResult.ok ? (
                      <CheckCircle2
                        className="h-4 w-4 shrink-0 text-positive"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <XCircle
                        className="h-4 w-4 shrink-0 text-status-blocked"
                        strokeWidth={1.75}
                      />
                    )}
                    <StatusTag
                      label={partnerTestResult.ok ? 'Verified' : 'Verification Failed'}
                      tone={partnerTestResult.ok ? 'healthy' : 'blocked'}
                    />
                    {partnerTestStale ? (
                      <StatusTag label="Fields edited — re-test" tone="alert" />
                    ) : null}
                  </div>
                  <span className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10.5px] text-mid">
                    {Math.round(partnerTestResult.latencyMs)} ms
                  </span>
                </div>

                <p className="leading-relaxed text-ink">{partnerTestResult.message}</p>

                {partnerTestResult.ok &&
                (typeof partnerTestResult.keyCount === 'number' ||
                  partnerTestResult.algorithmHint ||
                  (partnerTestResult.keyIds && partnerTestResult.keyIds.length > 0)) ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {typeof partnerTestResult.keyCount === 'number' ? (
                      <span className="rounded border border-status-healthy-border bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink">
                        {partnerTestResult.keyCount} key
                        {partnerTestResult.keyCount === 1 ? '' : 's'}
                      </span>
                    ) : null}
                    {partnerTestResult.algorithmHint ? (
                      <span className="rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-mid">
                        alg: {partnerTestResult.algorithmHint}
                      </span>
                    ) : null}
                    {partnerTestResult.keyIds && partnerTestResult.keyIds.length > 0 ? (
                      <span
                        className="max-w-full truncate rounded border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-mid"
                        title={partnerTestResult.keyIds.join(', ')}
                      >
                        kid: {partnerTestResult.keyIds.slice(0, 3).join(', ')}
                        {partnerTestResult.keyIds.length > 3
                          ? ` (+${partnerTestResult.keyIds.length - 3})`
                          : ''}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {partnerTestResult.remediation ? (
                  <div className="rounded-md border border-status-blocked-border/70 bg-card px-2.5 py-2 text-[11.5px] leading-relaxed text-mid">
                    {partnerTestResult.remediation}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="partner-citizen-claim" className="ledger-label">
                Citizen ID Claim
              </label>
              <input
                id="partner-citizen-claim"
                data-testid="partner-citizen-claim"
                type="text"
                required
                placeholder="pid"
                value={partnerCitizenIdClaim}
                onChange={(e) => setPartnerCitizenIdClaim(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-email-domain" className="ledger-label">
                Fallback Email Domain
              </label>
              <input
                id="partner-email-domain"
                type="text"
                required
                placeholder="citizen.gov.local"
                value={partnerEmailDomainFallback}
                onChange={(e) => setPartnerEmailDomainFallback(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div>
            <label htmlFor="partner-default-team" className="ledger-label">
              Default Program Cohort Team
            </label>
            <select
              id="partner-default-team"
              data-testid="partner-default-team"
              value={partnerDefaultTeamId}
              onChange={(e) => setPartnerDefaultTeamId(e.target.value)}
              className="ledger-input"
            >
              <option value="">— Auto-select default active team —</option>
              {allTeamsFlat.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.name} ({t.buName})
                </option>
              ))}
            </select>
          </div>

          {/* Optional Allowed Cohort Teams Multi-Select */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-ink-secondary">
                Allowed Cohort Teams (Optional)
              </span>
              {partnerAllowedTeamIds.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setPartnerAllowedTeamIds([])}
                  className="text-[11px] font-medium text-plot hover:underline"
                >
                  Clear ({partnerAllowedTeamIds.length})
                </button>
              ) : null}
            </div>
            <div
              data-testid="partner-allowed-teams-list"
              className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-paper p-2.5"
            >
              {allTeamsFlat.length === 0 ? (
                <p className="text-[11px] text-ink-muted">No active teams available.</p>
              ) : (
                allTeamsFlat.map((t) => {
                  const checked = partnerAllowedTeamIds.includes(t.teamId);
                  return (
                    <label
                      key={t.teamId}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-surface-hover"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          data-testid={`partner-allowed-team-${t.teamId}`}
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setPartnerAllowedTeamIds((prev) =>
                                prev.includes(t.teamId) ? prev : [...prev, t.teamId],
                              );
                            } else {
                              setPartnerAllowedTeamIds((prev) =>
                                prev.filter((id) => id !== t.teamId),
                              );
                            }
                          }}
                          className="h-3.5 w-3.5 accent-plot"
                        />
                        <span className="font-medium text-ink">{t.name}</span>
                      </span>
                      <span className="font-mono-tabular text-[10.5px] text-muted">
                        {t.buName}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
            <p className="ledger-hint">
              Restricts which teams a partner assertion&apos;s{' '}
              <code className="font-mono-tabular">team_id</code> claim may target. Leave unchecked
              to lock auto-provisioning strictly to the Default Program Cohort Team above.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="partner-monthly-usd" className="ledger-label">
                Monthly Cap (USD)
              </label>
              <input
                id="partner-monthly-usd"
                data-testid="partner-monthly-usd"
                type="number"
                min="0"
                step="0.5"
                value={partnerMonthlyUsd}
                onChange={(e) => setPartnerMonthlyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-daily-usd" className="ledger-label">
                Daily Cap (USD)
              </label>
              <input
                id="partner-daily-usd"
                data-testid="partner-daily-usd"
                type="number"
                min="0"
                step="0.25"
                value={partnerDailyUsd}
                onChange={(e) => setPartnerDailyUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="partner-max-parallel" className="ledger-label">
                Max Parallel Reqs
              </label>
              <input
                id="partner-max-parallel"
                data-testid="partner-max-parallel"
                type="number"
                min="1"
                max="1000"
                value={partnerMaxParallel}
                onChange={(e) => setPartnerMaxParallel(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-1">
            <label className="flex items-center gap-2 text-xs font-medium text-ink">
              <input
                id="partner-enabled-checkbox"
                type="checkbox"
                checked={partnerEnabled}
                onChange={(e) => setPartnerEnabled(e.target.checked)}
                className="h-4 w-4 accent-plot"
              />
              Portal Enabled
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-ink">
              <input
                id="partner-autoprovision-checkbox"
                type="checkbox"
                checked={partnerAllowAutoProvision}
                onChange={(e) => setPartnerAllowAutoProvision(e.target.checked)}
                className="h-4 w-4 accent-plot"
              />
              Auto-provision new citizens (1 Citizen = 1 Grant)
            </label>
          </div>
        </form>
      </SlideOverDrawer>
    </>
  );
}
