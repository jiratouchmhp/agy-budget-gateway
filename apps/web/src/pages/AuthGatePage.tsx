import React, { useEffect, useMemo, useState } from 'react';
import type {
  AuthSessionResponse,
  IdpProvider,
  OpsCapabilities,
  PublicTeamOption,
} from '@agy/shared';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  UserPlus,
  X,
} from 'lucide-react';
import {
  getAuthTeams,
  getOidcLoginUrl,
  loginUser,
  registerUser,
} from '../api/client';
import { StatusTag } from '../components/StatusTag';
import { formatAuthModeLabel, formatIdpProviderLabel } from '../utils/format';

type AuthTab = 'login' | 'register';

interface AuthGatePageProps {
  capabilities: OpsCapabilities;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
}

interface UrlAuthErrorNotice {
  code: string;
  title: string;
  detail: string;
  action: string;
  tone: 'blocked' | 'alert';
}

function isExternalIdp(provider: IdpProvider): boolean {
  return (
    provider === 'gcp_cloud_identity' ||
    provider === 'entra_id' ||
    provider === 'generic_oidc'
  );
}

function buildUrlAuthErrorNotice(code: string, email: string | null): UrlAuthErrorNotice {
  switch (code) {
    case 'unmapped_group':
      return {
        code,
        title: 'IdP Group Membership Required',
        detail: email
          ? `Your corporate account (${email}) signed in via SSO, but is not a member of an authorized IdP group mapped to an AI Gateway team.`
          : 'Your corporate account signed in via SSO, but is not a member of an authorized IdP group mapped to an AI Gateway team.',
        action:
          'Ask your organization administrator to add your account to a mapped IdP group in Identity & Access, then retry SSO sign-in.',
        tone: 'alert',
      };
    case 'domain_mismatch':
      return {
        code,
        title: 'Authorized Corporate Domain Required',
        detail:
          'Your Workspace hosted domain does not match this platform’s authorized corporate domain policy.',
        action: 'Sign in again using your approved corporate Google Workspace account.',
        tone: 'blocked',
      };
    case 'idp_error':
      return {
        code,
        title: 'Identity Provider Sign-In Cancelled or Rejected',
        detail:
          'Your identity provider returned an authentication error before completing sign-in.',
        action:
          'Retry SSO sign-in or confirm with your administrator that the OIDC application and Redirect URI are authorized.',
        tone: 'blocked',
      };
    case 'invalid_state':
    case 'invalid_nonce':
      return {
        code,
        title: 'SSO Login Session Expired',
        detail:
          'The PKCE authentication state expired or did not match the browser cookie.',
        action: 'Start a fresh SSO sign-in below.',
        tone: 'alert',
      };
    case 'discovery_failed':
    case 'token_exchange_failed':
    case 'jwks_failed':
    case 'invalid_id_token':
      return {
        code,
        title: 'Enterprise OIDC Token Verification Failed',
        detail:
          'The control plane could not complete OIDC token exchange or JWKS signature validation.',
        action:
          'Verify the OIDC Issuer URL, Client ID, and Secret Manager client secret (agy-oidc-client-secret).',
        tone: 'blocked',
      };
    case 'email_unverified':
    case 'missing_email':
      return {
        code,
        title: 'Verified Corporate Email Missing',
        detail: 'The identity provider did not supply a verified work email claim.',
        action:
          'Ensure the OIDC app registration returns a verified email claim under openid, email, and profile scopes.',
        tone: 'blocked',
      };
    case 'account_inactive':
      return {
        code,
        title: 'Account Suspended or Offboarded',
        detail: 'Your AI Gateway account is not active.',
        action: 'Contact your organization administrator to restore access.',
        tone: 'blocked',
      };
    case 'team_unavailable':
    case 'provisioning_failed':
      return {
        code,
        title: 'Automatic Team Provisioning Unavailable',
        detail: 'No active team could be assigned during just-in-time provisioning.',
        action: 'Contact your platform administrator to check team and group mapping configuration.',
        tone: 'blocked',
      };
    default:
      return {
        code,
        title: 'Enterprise Sign-In Error',
        detail: `Authentication could not be completed (${code}).`,
        action: 'Retry signing in or contact your organization administrator.',
        tone: 'blocked',
      };
  }
}

export function AuthGatePage({ capabilities, onAuthenticated }: AuthGatePageProps) {
  // Determine which of the 3 mutually exclusive states applies
  const isDay0Setup = !capabilities.onboardingCompleted;
  const isEnterpriseSsoState =
    capabilities.onboardingCompleted &&
    (capabilities.authMode === 'oidc_sso' ||
      (capabilities.oidcSsoReady &&
        capabilities.bootstrapAdminRetired &&
        isExternalIdp(capabilities.activeIdpProvider)));
  const isStandaloneLocalState = !isDay0Setup && !isEnterpriseSsoState;

  const canShowSelfRegistration =
    isStandaloneLocalState &&
    capabilities.allowLocalSelfRegistration === true &&
    !isExternalIdp(capabilities.activeIdpProvider);

  const [tab, setTab] = useState<AuthTab>('login');

  // Parse URL ?auth_error= & ?email= notice once on mount
  const initialUrlNotice = useMemo<UrlAuthErrorNotice | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const errCode = params.get('auth_error')?.trim();
    if (!errCode) return null;
    const email = params.get('email')?.trim() || null;
    return buildUrlAuthErrorNotice(errCode, email);
  }, []);
  const [urlNotice, setUrlNotice] = useState<UrlAuthErrorNotice | null>(initialUrlNotice);

  // Sign In state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Register state (only used in State C when allowLocalSelfRegistration === true)
  const [teams, setTeams] = useState<PublicTeamOption[]>([]);
  const [loadingTeams, setLoadingTeams] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [registerPassword, setRegisterPassword] = useState('');
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);
  const [teamId, setTeamId] = useState('');
  const [inviteCode, setInviteCode] = useState('');

  // Submission & helper state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedSecretCmd, setCopiedSecretCmd] = useState(false);

  const secretLookupCmd =
    'gcloud secrets versions access latest --secret="agy-bootstrap-admin-password-<env>"';

  useEffect(() => {
    if (isDay0Setup) {
      document.title = 'Initial Platform Setup — Antigravity Enterprise Gateway';
    } else if (isEnterpriseSsoState) {
      document.title = `Sign In with ${capabilities.oidcProviderLabel} — Antigravity`;
    } else {
      document.title =
        tab === 'register' && canShowSelfRegistration
          ? 'Create Developer Account — Antigravity Enterprise Gateway'
          : 'Sign In — Antigravity Enterprise Gateway';
    }
  }, [isDay0Setup, isEnterpriseSsoState, capabilities.oidcProviderLabel, tab, canShowSelfRegistration]);

  // Reset tab back to login if self-registration is unavailable
  useEffect(() => {
    if (!canShowSelfRegistration && tab === 'register') {
      setTab('login');
    }
  }, [canShowSelfRegistration, tab]);

  // Load teams ONLY when self-registration tab is actively permitted
  useEffect(() => {
    if (!canShowSelfRegistration) return;
    let active = true;
    setLoadingTeams(true);
    getAuthTeams()
      .then((list) => {
        if (!active) return;
        setTeams(list);
        if (list.length > 0) {
          setTeamId((prev) => prev || list[0].teamId);
        }
      })
      .catch(() => {
        if (active) setTeams([]);
      })
      .finally(() => {
        if (active) setLoadingTeams(false);
      });
    return () => {
      active = false;
    };
  }, [canShowSelfRegistration]);

  function dismissUrlNotice() {
    setUrlNotice(null);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('auth_error');
      url.searchParams.delete('email');
      window.history.replaceState({}, '', url.toString());
    }
  }

  function switchTab(next: AuthTab) {
    if (next === 'register' && !canShowSelfRegistration) return;
    setTab(next);
    setError(null);
  }

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedEmail = loginEmail.trim();
    if (!trimmedEmail || !loginPassword) {
      setError('Enter your work email and password to sign in.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await loginUser({
        email: trimmedEmail,
        password: loginPassword,
      });
      await onAuthenticated(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in. Check your credentials.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (displayName.trim().length < 2) {
      setError('Display name must be at least 2 characters.');
      return;
    }
    if (registerPassword.length < 10) {
      setError('Password must be at least 10 characters.');
      return;
    }
    if (!teamId) {
      setError('Select an active team to assign your developer quota.');
      return;
    }
    if (capabilities.selfServeInviteRequired && !inviteCode.trim()) {
      setError('An organization invite code is required to register.');
      return;
    }

    setSubmitting(true);
    try {
      const session = await registerUser({
        displayName: displayName.trim(),
        email: registerEmail.trim(),
        password: registerPassword,
        teamId,
        ...(capabilities.selfServeInviteRequired ? { inviteCode: inviteCode.trim() } : {}),
      });
      await onAuthenticated(session);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Registration failed. Review your details and retry.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  const passwordMeetsLength = registerPassword.length >= 10;
  const oidcLoginUrl = getOidcLoginUrl();

  const headerBadgeLabel = isDay0Setup
    ? 'INITIAL SETUP'
    : isEnterpriseSsoState
      ? 'ENTERPRISE SSO'
      : formatAuthModeLabel(capabilities.authMode).toUpperCase();

  return (
    <div
      data-testid="auth-gate-page"
      className="flex min-h-screen flex-col justify-between bg-canvas text-ink-primary"
    >
      {/* Top Minimal Editorial Masthead */}
      <header className="border-b border-border bg-surface/85">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between px-5 lg:px-8">
          <div className="flex items-center gap-2.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent text-white">
              <svg
                viewBox="0 0 24 24"
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
              >
                <path d="M4 18L12 5L20 18" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M7.5 14H16.5" strokeLinecap="round" />
                <path d="M5 18H19" strokeLinecap="round" />
              </svg>
            </span>
            <div className="leading-tight">
              <span className="block text-[13.5px] font-semibold tracking-tight text-ink-primary">
                Antigravity
              </span>
              <span className="block text-[10.5px] font-medium text-ink-muted">
                Enterprise AI Budget Gateway
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <StatusTag label={headerBadgeLabel} tone="cobalt" mono />
            {capabilities.telemetrySource === 'bigquery' ? (
              <StatusTag label="LIVE BIGQUERY" tone="healthy" mono />
            ) : null}
          </div>
        </div>
      </header>

      {/* Main Centered Single-Focus Entry Container */}
      <main className="mx-auto flex w-full max-w-[520px] flex-1 flex-col justify-center px-5 py-10 lg:py-14">
        {/* URL Query ?auth_error= Actionable Notice Banner */}
        {urlNotice ? (
          <div
            role="alert"
            data-testid="auth-url-error-banner"
            className={`mb-5 rounded-[10px] border p-4 text-xs shadow-[0_1px_2px_rgba(24,24,27,0.04)] ${
              urlNotice.tone === 'alert'
                ? 'border-status-alert-border bg-status-alert-bg/75 text-ink-primary'
                : 'border-status-blocked-border bg-status-blocked-bg/75 text-ink-primary'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldAlert
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    urlNotice.tone === 'alert' ? 'text-status-alert' : 'text-status-blocked'
                  }`}
                />
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p
                      className={`font-semibold ${
                        urlNotice.tone === 'alert' ? 'text-status-alert' : 'text-status-blocked'
                      }`}
                    >
                      {urlNotice.title}
                    </p>
                    <code className="rounded border border-border/80 bg-surface/80 px-1.5 py-0.5 font-mono-tabular text-[10px] text-ink-secondary">
                      {urlNotice.code}
                    </code>
                  </div>
                  <p className="leading-relaxed text-ink-primary">{urlNotice.detail}</p>
                  <p className="leading-relaxed text-ink-secondary">{urlNotice.action}</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss authentication notice"
                onClick={dismissUrlNotice}
                className="rounded p-1 text-ink-muted hover:bg-surface/60 hover:text-ink-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : null}

        {/* ================================================================= */}
        {/* STATE A — DAY-0 INITIAL SETUP (!capabilities.onboardingCompleted) */}
        {/* ================================================================= */}
        {isDay0Setup ? (
          <section
            data-testid="auth-state-day0"
            className="ledger-surface overflow-hidden"
          >
            <div className="border-b border-border bg-surface-subtle/60 px-6 py-4">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-[#1D4ED8] uppercase">
                  <KeyRound className="h-3.5 w-3.5" />
                  Day-0 Bootstrap Admin
                </span>
                <StatusTag label="STEP 0 OF 4" tone="cobalt" mono />
              </div>
              <h1 className="mt-2 text-[18px] font-semibold tracking-tight text-ink-primary">
                Initial Platform Setup — Bootstrap Admin
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                Sign in with the bootstrap administrator account to connect your enterprise IdP,
                configure teams &amp; budgets, and activate user access.
              </p>
            </div>

            <div className="space-y-5 p-6">
              {/* Secret Manager Helper Callout */}
              <div className="rounded-lg border border-[#BFDBFE] bg-[#EFF6FF]/65 p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#1D4ED8]">
                    <Terminal className="h-3.5 w-3.5" />
                    Retrieve One-Time Setup Password
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(secretLookupCmd);
                      setCopiedSecretCmd(true);
                      window.setTimeout(() => setCopiedSecretCmd(false), 1800);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-[#BFDBFE] bg-surface px-2 py-0.5 text-[11px] font-medium text-[#1D4ED8] hover:bg-surface-hover"
                  >
                    {copiedSecretCmd ? (
                      <Check className="h-3 w-3 text-status-healthy" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedSecretCmd ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <p className="mt-1.5 leading-relaxed text-ink-secondary">
                  Fetch the provisioned bootstrap password from Google Cloud Secret Manager (
                  <code className="font-mono-tabular font-medium text-ink-primary">
                    agy-bootstrap-admin-password-&lt;env&gt;
                  </code>
                  ):
                </p>
                <pre className="mt-2 overflow-x-auto rounded border border-border bg-surface px-2.5 py-2 font-mono-tabular text-[11px] text-ink-primary">
                  {secretLookupCmd}
                </pre>
              </div>

              {error ? (
                <div
                  role="alert"
                  data-testid="auth-error-banner"
                  className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="leading-relaxed">{error}</span>
                </div>
              ) : null}

              <form
                onSubmit={handleLoginSubmit}
                data-testid="auth-login-form"
                className="space-y-4"
              >
                <div>
                  <label
                    htmlFor="auth-login-email"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    Bootstrap Admin Email
                  </label>
                  <input
                    id="auth-login-email"
                    data-testid="auth-login-email"
                    type="email"
                    autoComplete="email"
                    required
                    placeholder="admin@company.com"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    className="ledger-input"
                  />
                </div>

                <div>
                  <label
                    htmlFor="auth-login-password"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    One-Time Setup Password
                  </label>
                  <div className="relative">
                    <input
                      id="auth-login-password"
                      data-testid="auth-login-password"
                      type={showLoginPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      placeholder="Paste setup password from Secret Manager"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      className="ledger-input pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowLoginPassword((v) => !v)}
                      aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                    >
                      {showLoginPassword ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  id="btn-auth-login"
                  data-testid="btn-auth-login"
                  disabled={submitting}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] border border-[#1D4ED8] bg-[#1D4ED8] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-55"
                >
                  {submitting ? 'Verifying Bootstrap Admin…' : 'Sign In & Begin Platform Setup'}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </form>

              <p className="border-t border-border pt-3.5 text-center text-[11.5px] leading-relaxed text-ink-muted">
                Developer accounts and SSO sign-in become available automatically once initial
                platform onboarding is complete.
              </p>
            </div>
          </section>
        ) : null}

        {/* ================================================================= */}
        {/* STATE B — ENTERPRISE SSO STEADY-STATE (AUTH_MODE === 'oidc_sso')  */}
        {/* ================================================================= */}
        {isEnterpriseSsoState ? (
          <section
            data-testid="auth-state-sso"
            className="ledger-surface overflow-hidden"
          >
            <div className="border-b border-border bg-surface-subtle/60 px-6 py-5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-[#1D4ED8] uppercase">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Enterprise Identity SSO
                </span>
                <StatusTag
                  label={formatIdpProviderLabel(capabilities.activeIdpProvider)}
                  tone="healthy"
                />
              </div>
              <h1 className="mt-2.5 text-[20px] font-semibold tracking-tight text-ink-primary">
                Sign in to Antigravity
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-ink-secondary">
                Access the Operations Console and Developer Self-Serve Portal using your corporate
                single sign-on account.
              </p>
            </div>

            <div className="space-y-5 p-6">
              {!capabilities.oidcSsoReady ? (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/70 px-3.5 py-2.5 text-xs text-status-alert"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="leading-relaxed text-ink-primary">
                    OIDC SSO requires an HTTPS Issuer URL and Client ID in Identity &amp; Access.
                    {!capabilities.bootstrapAdminRetired
                      ? ' Use break-glass admin recovery below to finish IdP configuration.'
                      : ''}
                  </span>
                </div>
              ) : null}

              <a
                href={oidcLoginUrl}
                id="btn-oidc-sso-login"
                data-testid="btn-oidc-sso-login"
                className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] border border-[#1D4ED8] bg-[#1D4ED8] px-4 py-3 text-[13.5px] font-semibold text-white transition-colors hover:bg-[#1E40AF]"
              >
                <Lock className="h-4 w-4" />
                Sign in with {capabilities.oidcProviderLabel}
                <ArrowRight className="h-4 w-4" />
              </a>

              <div className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-secondary">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink-primary">Access policy</span>
                  <span className="font-mono-tabular text-[10.5px] text-ink-muted">
                    {capabilities.unmappedUserPolicy === 'deny'
                      ? 'STRICT GROUP MAPPING'
                      : 'JIT DEFAULT TEAM'}
                  </span>
                </div>
                <p className="mt-1">
                  {capabilities.unmappedUserPolicy === 'deny'
                    ? 'Roles and team budget caps are assigned automatically from your enterprise IdP group memberships.'
                    : 'Authenticated corporate users inherit mapped IdP group roles or auto-enroll into the default pilot team.'}
                </p>
              </div>

              {!capabilities.bootstrapAdminRetired ? (
                <details
                  data-testid="break-glass-recovery"
                  className="group border-t border-border pt-4"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-ink-muted transition-colors hover:text-ink-primary">
                    <span>Break-glass admin recovery</span>
                    <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                  </summary>

                  <form
                    onSubmit={handleLoginSubmit}
                    data-testid="auth-login-form"
                    className="mt-4 space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4"
                  >
                    <p className="text-[11.5px] leading-relaxed text-ink-secondary">
                      Emergency local administrator access. Retire this password from Identity
                      &amp; Access once SSO admin sign-in is confirmed.
                    </p>

                    {error ? (
                      <div
                        role="alert"
                        data-testid="auth-error-banner"
                        className="flex items-start gap-2 rounded-md border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2 text-xs text-status-blocked"
                      >
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{error}</span>
                      </div>
                    ) : null}

                    <div>
                      <label
                        htmlFor="auth-login-email"
                        className="mb-1 block text-[11.5px] font-medium text-ink-secondary"
                      >
                        Admin Email
                      </label>
                      <input
                        id="auth-login-email"
                        data-testid="auth-login-email"
                        type="email"
                        autoComplete="email"
                        required
                        placeholder="admin@company.com"
                        value={loginEmail}
                        onChange={(e) => setLoginEmail(e.target.value)}
                        className="ledger-input py-1.5 text-xs"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="auth-login-password"
                        className="mb-1 block text-[11.5px] font-medium text-ink-secondary"
                      >
                        Recovery Password
                      </label>
                      <div className="relative">
                        <input
                          id="auth-login-password"
                          data-testid="auth-login-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          autoComplete="current-password"
                          required
                          placeholder="Enter break-glass password"
                          value={loginPassword}
                          onChange={(e) => setLoginPassword(e.target.value)}
                          className="ledger-input py-1.5 pr-9 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => setShowLoginPassword((v) => !v)}
                          aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                        >
                          {showLoginPassword ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <button
                      type="submit"
                      id="btn-auth-login"
                      data-testid="btn-auth-login"
                      disabled={submitting}
                      className="ledger-btn-secondary w-full justify-center py-2 text-xs"
                    >
                      {submitting ? 'Signing in…' : 'Sign In (Break-Glass Admin)'}
                    </button>
                  </form>
                </details>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* ================================================================= */}
        {/* STATE C — STANDALONE LOCAL MODE (local_pilot | self_serve)        */}
        {/* ================================================================= */}
        {isStandaloneLocalState ? (
          <section
            data-testid="auth-state-local"
            className="ledger-surface overflow-hidden"
          >
            {/* Segmented Tab Bar ONLY when allowLocalSelfRegistration === true */}
            {canShowSelfRegistration ? (
              <div className="border-b border-border bg-surface-subtle/60 p-3">
                <div
                  role="tablist"
                  aria-label="Authentication mode"
                  className="grid grid-cols-2 rounded-lg border border-border bg-canvas p-0.5"
                >
                  <button
                    type="button"
                    id="auth-tab-login"
                    data-testid="auth-tab-login"
                    role="tab"
                    aria-selected={tab === 'login'}
                    onClick={() => switchTab('login')}
                    className={`rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
                      tab === 'login'
                        ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)] ring-1 ring-border'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    Sign In
                  </button>
                  <button
                    type="button"
                    id="auth-tab-register"
                    data-testid="auth-tab-register"
                    role="tab"
                    aria-selected={tab === 'register'}
                    onClick={() => switchTab('register')}
                    className={`rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
                      tab === 'register'
                        ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)] ring-1 ring-border'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    Create Developer Account
                  </button>
                </div>
              </div>
            ) : null}

            <div className="p-6">
              {error ? (
                <div
                  role="alert"
                  data-testid="auth-error-banner"
                  className="mb-5 flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="leading-relaxed">{error}</span>
                </div>
              ) : null}

              {tab === 'login' || !canShowSelfRegistration ? (
                <form
                  onSubmit={handleLoginSubmit}
                  data-testid="auth-login-form"
                  className="space-y-4"
                >
                  <div>
                    <h1 className="text-[18px] font-semibold tracking-tight text-ink-primary">
                      Sign in to Antigravity
                    </h1>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      Enter your work email and password to access your workspace.
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="auth-login-email"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      Work Email
                    </label>
                    <input
                      id="auth-login-email"
                      data-testid="auth-login-email"
                      type="email"
                      autoComplete="email"
                      required
                      placeholder="you@company.com"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="auth-login-password"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      Password
                    </label>
                    <div className="relative">
                      <input
                        id="auth-login-password"
                        data-testid="auth-login-password"
                        type={showLoginPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        required
                        placeholder="Enter your password"
                        value={loginPassword}
                        onChange={(e) => setLoginPassword(e.target.value)}
                        className="ledger-input pr-10"
                      />
                      <button
                        type="button"
                        onClick={() => setShowLoginPassword((v) => !v)}
                        aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                      >
                        {showLoginPassword ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    id="btn-auth-login"
                    data-testid="btn-auth-login"
                    disabled={submitting}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] border border-[#1D4ED8] bg-[#1D4ED8] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {submitting ? 'Signing in…' : 'Sign In'}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>

                  {isExternalIdp(capabilities.activeIdpProvider) && capabilities.oidcSsoReady ? (
                    <div className="space-y-3 border-t border-border pt-4">
                      <a
                        href={oidcLoginUrl}
                        data-testid="btn-oidc-sso-login"
                        className="ledger-btn-secondary w-full justify-center py-2 text-xs"
                      >
                        <Lock className="h-3.5 w-3.5 text-[#1D4ED8]" />
                        Sign in with {capabilities.oidcProviderLabel}
                      </a>
                    </div>
                  ) : null}

                  <div className="border-t border-border pt-4 text-center text-xs text-ink-muted">
                    {canShowSelfRegistration ? (
                      <>
                        Need developer gateway access?{' '}
                        <button
                          type="button"
                          onClick={() => switchTab('register')}
                          className="font-semibold text-[#1D4ED8] hover:underline"
                        >
                          Create a developer account
                        </button>
                      </>
                    ) : (
                      <span data-testid="auth-admin-provisioned-note">
                        Accounts are provisioned by your platform administrator.
                      </span>
                    )}
                  </div>
                </form>
              ) : (
                <form
                  onSubmit={handleRegisterSubmit}
                  data-testid="auth-register-form"
                  className="space-y-4"
                >
                  <div>
                    <h1 className="text-[18px] font-semibold tracking-tight text-ink-primary">
                      Create Developer Account
                    </h1>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      Self-enroll into your team pool with an active personal quota ($100/mo ·
                      $25/day).
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="auth-register-name"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      Full Name
                    </label>
                    <input
                      id="auth-register-name"
                      data-testid="auth-register-name"
                      type="text"
                      autoComplete="name"
                      required
                      minLength={2}
                      placeholder="Alex Rivera"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="auth-register-email"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      Work Email
                    </label>
                    <input
                      id="auth-register-email"
                      data-testid="auth-register-email"
                      type="email"
                      autoComplete="email"
                      required
                      placeholder={
                        capabilities.selfServeAllowedDomains[0]
                          ? `you@${capabilities.selfServeAllowedDomains[0]}`
                          : 'you@company.com'
                      }
                      value={registerEmail}
                      onChange={(e) => setRegisterEmail(e.target.value)}
                      className="ledger-input"
                    />
                    {capabilities.selfServeAllowedDomains.length > 0 ? (
                      <p
                        data-testid="auth-domain-hint"
                        className="mt-1 text-[11px] text-ink-muted"
                      >
                        Allowed email domains:{' '}
                        <span className="font-mono-tabular text-ink-secondary">
                          {capabilities.selfServeAllowedDomains.map((d) => `@${d}`).join(', ')}
                        </span>
                      </p>
                    ) : null}
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <label
                        htmlFor="auth-register-password"
                        className="text-xs font-medium text-ink-secondary"
                      >
                        Password
                      </label>
                      <span
                        className={`inline-flex items-center gap-1 font-mono-tabular text-[11px] ${
                          passwordMeetsLength ? 'text-status-healthy' : 'text-ink-muted'
                        }`}
                      >
                        {passwordMeetsLength ? <CheckCircle2 className="h-3 w-3" /> : null}
                        {registerPassword.length}/10+ chars
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        id="auth-register-password"
                        data-testid="auth-register-password"
                        type={showRegisterPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={10}
                        placeholder="Minimum 10 characters"
                        value={registerPassword}
                        onChange={(e) => setRegisterPassword(e.target.value)}
                        className="ledger-input pr-10"
                      />
                      <button
                        type="button"
                        onClick={() => setShowRegisterPassword((v) => !v)}
                        aria-label={showRegisterPassword ? 'Hide password' : 'Show password'}
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink-primary"
                      >
                        {showRegisterPassword ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="auth-register-team"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      Engineering Team
                    </label>
                    <select
                      id="auth-register-team"
                      data-testid="auth-register-team"
                      required
                      disabled={loadingTeams || teams.length === 0}
                      value={teamId}
                      onChange={(e) => setTeamId(e.target.value)}
                      className="ledger-input"
                    >
                      {loadingTeams ? (
                        <option value="">Loading teams…</option>
                      ) : teams.length === 0 ? (
                        <option value="">No active teams available</option>
                      ) : (
                        teams.map((t) => (
                          <option key={t.teamId} value={t.teamId}>
                            {t.name} — {t.buName}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  {capabilities.selfServeInviteRequired ? (
                    <div>
                      <label
                        htmlFor="auth-register-invite"
                        className="mb-1.5 block text-xs font-medium text-ink-secondary"
                      >
                        Organization Invite Code
                      </label>
                      <input
                        id="auth-register-invite"
                        data-testid="auth-register-invite"
                        type="text"
                        required
                        autoComplete="off"
                        placeholder="Enter team invite code"
                        value={inviteCode}
                        onChange={(e) => setInviteCode(e.target.value)}
                        className="ledger-input font-mono-tabular text-xs"
                      />
                    </div>
                  ) : null}

                  <button
                    type="submit"
                    id="btn-auth-register"
                    data-testid="btn-auth-register"
                    disabled={submitting || loadingTeams || teams.length === 0}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] border border-[#1D4ED8] bg-[#1D4ED8] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {submitting ? 'Creating Account…' : 'Create Developer Account'}
                  </button>

                  <div className="border-t border-border pt-4 text-center text-xs text-ink-muted">
                    Already have an account?{' '}
                    <button
                      type="button"
                      onClick={() => switchTab('login')}
                      className="font-semibold text-[#1D4ED8] hover:underline"
                    >
                      Sign in instead
                    </button>
                  </div>
                </form>
              )}
            </div>
          </section>
        ) : null}
      </main>

      {/* Subtle Editorial Footer */}
      <footer className="border-t border-border bg-surface/50 py-3.5">
        <div className="mx-auto flex max-w-[960px] flex-wrap items-center justify-between gap-2 px-5 text-[11.5px] text-ink-muted lg:px-8">
          <span>Antigravity Control Plane · HTTP-Only Signed Session Cookies (SameSite=Lax)</span>
          <span className="font-mono-tabular">
            AUTH_MODE={capabilities.authMode} · IDP={capabilities.activeIdpProvider}
          </span>
        </div>
      </footer>
    </div>
  );
}
