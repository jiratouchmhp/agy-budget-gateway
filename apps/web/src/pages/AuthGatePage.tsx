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
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  Lock,
  ShieldAlert,
  ShieldCheck,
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
import { ThemeSegmentedToggle } from '../components/ThemeProvider';
import { AntigravityLogo } from '../components/icons/BrandIcons';
import {
  PortalLocaleToggle,
  usePortalLocale,
  type PortalCopy,
} from '../i18n/portalCopy';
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

function buildUrlAuthErrorNotice(
  code: string,
  email: string | null,
  copy: PortalCopy['authGate'],
): UrlAuthErrorNotice {
  const errs = copy.urlErrors;
  switch (code) {
    case 'unmapped_group':
      return {
        code,
        title: errs.unmapped_group.title,
        detail: email
          ? errs.unmapped_group.detailWithEmail.replace('{email}', email)
          : errs.unmapped_group.detailNoEmail,
        action: errs.unmapped_group.action,
        tone: 'alert',
      };
    case 'domain_mismatch':
      return {
        code,
        title: errs.domain_mismatch.title,
        detail: errs.domain_mismatch.detail,
        action: errs.domain_mismatch.action,
        tone: 'blocked',
      };
    case 'idp_error':
      return {
        code,
        title: errs.idp_error.title,
        detail: errs.idp_error.detail,
        action: errs.idp_error.action,
        tone: 'blocked',
      };
    case 'invalid_state':
    case 'invalid_nonce':
      return {
        code,
        title: errs.invalid_state.title,
        detail: errs.invalid_state.detail,
        action: errs.invalid_state.action,
        tone: 'alert',
      };
    case 'discovery_failed':
    case 'token_exchange_failed':
    case 'jwks_failed':
    case 'invalid_id_token':
      return {
        code,
        title: errs.token_error.title,
        detail: errs.token_error.detail,
        action: errs.token_error.action,
        tone: 'blocked',
      };
    case 'email_unverified':
    case 'missing_email':
      return {
        code,
        title: errs.email_missing.title,
        detail: errs.email_missing.detail,
        action: errs.email_missing.action,
        tone: 'blocked',
      };
    case 'account_inactive':
      return {
        code,
        title: errs.account_inactive.title,
        detail: errs.account_inactive.detail,
        action: errs.account_inactive.action,
        tone: 'blocked',
      };
    case 'team_unavailable':
    case 'provisioning_failed':
      return {
        code,
        title: errs.provisioning_failed.title,
        detail: errs.provisioning_failed.detail,
        action: errs.provisioning_failed.action,
        tone: 'blocked',
      };
    default:
      return {
        code,
        title: errs.default.title,
        detail: errs.default.detail.replace('{code}', code),
        action: errs.default.action,
        tone: 'blocked',
      };
  }
}

export function AuthGatePage({ capabilities, onAuthenticated }: AuthGatePageProps) {
  const { locale, setLocale, copy } = usePortalLocale();
  const t = copy.authGate;

  // 3 clean, mutually exclusive sign-in states:
  // 1) IdP-Enforced: bootstrapAdminRetired === true or authMode === 'gcp_identity'
  // 2) Hybrid Transition: oidcSsoReady && !bootstrapAdminRetired
  // 3) Standalone Local: !oidcSsoReady (direct Email + Password form — never collapsed in <details>)
  const isIdpEnforced =
    capabilities.authMode === 'gcp_identity' ||
    capabilities.bootstrapAdminRetired === true;
  const isHybridTransition = !isIdpEnforced && capabilities.oidcSsoReady === true;
  const isStandaloneLocal = !isIdpEnforced && !isHybridTransition;

  const allowExplicitBreakGlass =
    (capabilities as OpsCapabilities & { allowBootstrapRecovery?: boolean })
      .allowBootstrapRecovery === true;

  const canShowSelfRegistration =
    isStandaloneLocal &&
    capabilities.allowLocalSelfRegistration === true &&
    capabilities.onboardingCompleted === true &&
    !isExternalIdp(capabilities.activeIdpProvider);

  const [tab, setTab] = useState<AuthTab>('login');

  // Parse URL ?auth_error= & ?email= once so it re-renders cleanly on locale toggle
  const initialUrlParams = useMemo<{ code: string; email: string | null } | null>(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const errCode = params.get('auth_error')?.trim();
    if (!errCode) return null;
    const email = params.get('email')?.trim() || null;
    return { code: errCode, email };
  }, []);
  const [urlNoticeDismissed, setUrlNoticeDismissed] = useState(false);

  const urlNotice = useMemo<UrlAuthErrorNotice | null>(() => {
    if (!initialUrlParams || urlNoticeDismissed) return null;
    return buildUrlAuthErrorNotice(initialUrlParams.code, initialUrlParams.email, t);
  }, [initialUrlParams, urlNoticeDismissed, t]);

  // Sign In state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Register state (only when Standalone Local + allowLocalSelfRegistration + onboardingCompleted)
  const [teams, setTeams] = useState<PublicTeamOption[]>([]);
  const [loadingTeams, setLoadingTeams] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [registerPassword, setRegisterPassword] = useState('');
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);
  const [teamId, setTeamId] = useState('');
  const [inviteCode, setInviteCode] = useState('');

  // Submission state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isIdpEnforced) {
      document.title = `${t.ssoButtonPrefix} ${capabilities.oidcProviderLabel} — Antigravity`;
    } else if (isHybridTransition) {
      document.title = `${t.localSignInTitle} — Antigravity`;
    } else {
      document.title =
        tab === 'register' && canShowSelfRegistration
          ? `${t.registerTitle} — Antigravity`
          : `${t.localSignInTitle} — Antigravity`;
    }
  }, [
    isIdpEnforced,
    isHybridTransition,
    capabilities.oidcProviderLabel,
    tab,
    canShowSelfRegistration,
    t,
  ]);

  useEffect(() => {
    if (!canShowSelfRegistration && tab === 'register') {
      setTab('login');
    }
  }, [canShowSelfRegistration, tab]);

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
    setUrlNoticeDismissed(true);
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
      setError(t.errEnterCredentials);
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
      setError(err instanceof Error ? err.message : t.errSignInFailed);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (displayName.trim().length < 2) {
      setError(t.errNameTooShort);
      return;
    }
    if (registerPassword.length < 10) {
      setError(t.errPasswordTooShort);
      return;
    }
    if (!teamId) {
      setError(t.errTeamRequired);
      return;
    }
    if (capabilities.selfServeInviteRequired && !inviteCode.trim()) {
      setError(t.errInviteRequired);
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
      setError(err instanceof Error ? err.message : t.errRegisterFailed);
    } finally {
      setSubmitting(false);
    }
  }

  const passwordMeetsLength = registerPassword.length >= 10;
  const oidcLoginUrl = getOidcLoginUrl();
  const enabledOidcSources = useMemo(() => {
    const list = capabilities.enabledOidcSources ?? [];
    return [...list].sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [capabilities.enabledOidcSources]);
  const hasMultiOidcSources = enabledOidcSources.length > 1;
  const isPlatformManagedRoles = capabilities.roleManagementMode === 'platform_managed';

  const headerBadgeLabel = isIdpEnforced
    ? t.badgeEnterpriseSso
    : isHybridTransition
      ? 'HYBRID SSO'
      : !capabilities.onboardingCompleted
        ? t.badgeInitialSetup
        : formatAuthModeLabel(capabilities.authMode).toUpperCase();

  function renderSsoButtons() {
    if (hasMultiOidcSources) {
      return (
        <div className="space-y-2.5" data-testid="multi-oidc-signin-list">
          {enabledOidcSources.map((src, index) => {
            const sourceLoginUrl = `${oidcLoginUrl}?sourceId=${encodeURIComponent(src.sourceId)}`;
            const isPrimaryBtn = src.isPrimary || index === 0;
            return (
              <a
                key={src.sourceId}
                href={sourceLoginUrl}
                id={isPrimaryBtn ? 'btn-oidc-sso-login' : `btn-oidc-sso-login-${src.sourceId}`}
                data-testid={`btn-oidc-sso-source-${src.sourceId}`}
                className={
                  isPrimaryBtn
                    ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-plot bg-plot px-4 py-3 text-[13.5px] font-semibold text-white transition-colors hover:border-accent-hover hover:bg-accent-hover'
                    : 'flex w-full items-center justify-between gap-3 rounded-lg border border-line bg-card px-4 py-2.5 text-[13px] font-semibold text-ink transition-colors hover:border-plot hover:bg-paper'
                }
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Lock
                    className={`h-4 w-4 shrink-0 ${isPrimaryBtn ? 'text-white' : 'text-plot'}`}
                  />
                  <span className="min-w-0 text-left">
                    <span className="block truncate">
                      {t.ssoButtonPrefix} {src.name}
                    </span>
                    {src.allowedDomains.length > 0 ? (
                      <span
                        className={`block truncate font-mono-tabular text-[10.5px] font-normal ${
                          isPrimaryBtn ? 'text-white/80' : 'text-muted'
                        }`}
                      >
                        {src.allowedDomains.map((d) => `@${d}`).join(', ')}
                      </span>
                    ) : (
                      <span
                        className={`block truncate text-[10.5px] font-normal ${
                          isPrimaryBtn ? 'text-white/80' : 'text-muted'
                        }`}
                      >
                        {formatIdpProviderLabel(src.provider)}
                      </span>
                    )}
                  </span>
                </span>
                <ArrowRight className="h-4 w-4 shrink-0" />
              </a>
            );
          })}
        </div>
      );
    }

    return (
      <a
        href={oidcLoginUrl}
        id="btn-oidc-sso-login"
        data-testid="btn-oidc-sso-login"
        className="ledger-btn-primary w-full py-3 text-[13.5px] font-semibold"
      >
        <Lock className="h-4 w-4" aria-hidden="true" />
        {t.ssoButtonPrefix} {capabilities.oidcProviderLabel}
        <ArrowRight className="h-4 w-4" aria-hidden="true" />
      </a>
    );
  }

  return (
    <div
      data-testid="auth-gate-page"
      className="flex min-h-screen flex-col justify-between bg-canvas text-ink"
    >
      {/* Top Minimal Preline Masthead */}
      <header className="border-b border-line bg-card/90 backdrop-blur-xs">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-5 lg:px-8">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-card shadow-2xs">
              <AntigravityLogo size={20} />
            </span>
            <div className="leading-tight">
              <span className="block text-[13.5px] font-semibold tracking-tight text-ink">
                Antigravity
              </span>
              <span className="block text-[10.5px] font-medium text-muted">
                {t.brandSubtitle}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <StatusTag label={headerBadgeLabel} tone="cobalt" mono />
            <ThemeSegmentedToggle size="sm" />
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
          </div>
        </div>
      </header>

      {/* Main Centered Single-Focus Entry Container */}
      <main className="mx-auto flex w-full max-w-[500px] flex-1 flex-col justify-center px-5 py-10 lg:py-14">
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
                aria-label={copy.common.close}
                onClick={dismissUrlNotice}
                className="rounded p-1 text-ink-muted hover:bg-surface/60 hover:text-ink-primary"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : null}

        {/* ================================================================= */}
        {/* STATE C — IDP-ENFORCED (bootstrapAdminRetired || gcp_identity)    */}
        {/* ================================================================= */}
        {isIdpEnforced ? (
          <section
            data-testid="auth-state-sso"
            className="preline-card overflow-hidden"
          >
            <div className="border-b border-line bg-paper/70 px-6 py-5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-plot uppercase">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {t.ssoTag}
                </span>
                <StatusTag
                  label={
                    hasMultiOidcSources
                      ? `${enabledOidcSources.length} SSO Providers`
                      : formatIdpProviderLabel(capabilities.activeIdpProvider)
                  }
                  tone="healthy"
                />
              </div>
              <h1 className="mt-2.5 text-[20px] font-semibold tracking-tight text-ink">
                {t.ssoTitle}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-mid">{t.ssoSubtitle}</p>
            </div>

            <div className="space-y-5 p-6">
              {!capabilities.oidcSsoReady && capabilities.authMode !== 'gcp_identity' ? (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/70 px-3.5 py-2.5 text-xs text-status-alert"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="leading-relaxed text-ink-primary">{t.ssoNotReadyNotice}</span>
                </div>
              ) : null}

              {capabilities.authMode === 'gcp_identity' && !capabilities.oidcSsoReady ? (
                <button
                  type="button"
                  id="btn-oidc-sso-login"
                  data-testid="btn-oidc-sso-login"
                  onClick={() => window.location.reload()}
                  className="ledger-btn-primary w-full py-3 text-[13.5px] font-semibold"
                >
                  <Lock className="h-4 w-4" aria-hidden="true" />
                  {t.ssoButtonPrefix} {formatIdpProviderLabel('gcp_cloud_identity')}
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                renderSsoButtons()
              )}

              <div className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-secondary">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink-primary">{t.accessPolicyLabel}</span>
                  <span className="font-mono-tabular text-[10.5px] text-ink-muted">
                    {isPlatformManagedRoles
                      ? 'PLATFORM-MANAGED ROLES'
                      : capabilities.unmappedUserPolicy === 'deny'
                        ? t.accessPolicyStrictTag
                        : t.accessPolicyJitTag}
                  </span>
                </div>
                <p className="mt-1">
                  {isPlatformManagedRoles
                    ? 'Your identity provider verifies sign-in and employment status. Workspace admins manage roles and team budgets directly inside this platform.'
                    : capabilities.unmappedUserPolicy === 'deny'
                      ? t.accessPolicyStrictDesc
                      : t.accessPolicyJitDesc}
                </p>
              </div>

              {allowExplicitBreakGlass ? (
                <details
                  data-testid="break-glass-recovery"
                  className="group border-t border-border pt-4"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-ink-muted transition-colors hover:text-ink-primary">
                    <span>{t.breakGlassTitle}</span>
                    <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                  </summary>

                  <form
                    onSubmit={handleLoginSubmit}
                    data-testid="auth-login-form"
                    className="mt-4 space-y-3.5 rounded-lg border border-border bg-surface-subtle/35 p-4"
                  >
                    <p className="text-[11.5px] leading-relaxed text-ink-secondary">
                      {t.breakGlassDesc}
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
                      <label htmlFor="auth-login-email" className="ledger-label">
                        {t.breakGlassEmailLabel}
                      </label>
                      <input
                        id="auth-login-email"
                        data-testid="auth-login-email"
                        type="email"
                        autoComplete="email"
                        required
                        placeholder="admin@organization.example"
                        value={loginEmail}
                        onChange={(e) => setLoginEmail(e.target.value)}
                        className="ledger-input"
                      />
                    </div>

                    <div>
                      <label htmlFor="auth-login-password" className="ledger-label">
                        {t.breakGlassPasswordLabel}
                      </label>
                      <div className="relative">
                        <input
                          id="auth-login-password"
                          data-testid="auth-login-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          autoComplete="current-password"
                          required
                          placeholder={t.breakGlassPasswordPlaceholder}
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
                      className="ledger-btn-secondary w-full justify-center py-2 text-xs"
                    >
                      {submitting ? t.breakGlassSubmitBusy : t.breakGlassSubmitIdle}
                    </button>
                  </form>
                </details>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* ================================================================= */}
        {/* STATE B — HYBRID TRANSITION (SSO primary + direct local sign-in)  */}
        {/* ================================================================= */}
        {isHybridTransition ? (
          <section
            data-testid="auth-state-hybrid"
            className="preline-card overflow-hidden"
          >
            <div className="border-b border-line bg-paper/70 px-6 py-5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-plot uppercase">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {t.ssoTag}
                </span>
                <StatusTag
                  label={
                    hasMultiOidcSources
                      ? `${enabledOidcSources.length} SSO Providers`
                      : formatIdpProviderLabel(capabilities.activeIdpProvider)
                  }
                  tone="healthy"
                />
              </div>
              <h1 className="mt-2.5 text-[20px] font-semibold tracking-tight text-ink">
                {t.ssoTitle}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-mid">
                {capabilities.onboardingCompleted
                  ? t.ssoSubtitle
                  : 'Sign in with your organization SSO provider or local administrator credentials to finish setup.'}
              </p>
            </div>

            <div className="space-y-5 p-6">
              {/* Prominent SSO action(s) at top */}
              {renderSsoButtons()}

              {/* Subtle divider between SSO and direct local account form */}
              <div className="relative flex items-center py-1" role="separator">
                <div className="flex-1 border-t border-line" />
                <span className="px-3 text-[11px] font-medium text-muted">
                  or sign in with local account
                </span>
                <div className="flex-1 border-t border-line" />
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

              {/* Direct Email + Password Form (never collapsed) */}
              <form
                onSubmit={handleLoginSubmit}
                data-testid="auth-login-form"
                className="space-y-3.5"
              >
                <div>
                  <label htmlFor="auth-login-email" className="ledger-label">
                    {t.workEmailLabel}
                  </label>
                  <input
                    id="auth-login-email"
                    data-testid="auth-login-email"
                    type="email"
                    autoComplete="email"
                    required
                    placeholder="you@organization.example"
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    className="ledger-input"
                  />
                </div>

                <div>
                  <label htmlFor="auth-login-password" className="ledger-label">
                    {t.passwordLabel}
                  </label>
                  <div className="relative">
                    <input
                      id="auth-login-password"
                      data-testid="auth-login-password"
                      type={showLoginPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      placeholder={t.passwordPlaceholder}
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
                  className="ledger-btn-secondary w-full justify-center py-2.5 text-[13px] font-semibold"
                >
                  {submitting ? t.signInBusy : t.signInIdle}
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </form>
            </div>
          </section>
        ) : null}

        {/* ================================================================= */}
        {/* STATE A — STANDALONE LOCAL (!oidcSsoReady, direct Sign-In card)   */}
        {/* ================================================================= */}
        {isStandaloneLocal ? (
          <section
            data-testid="auth-state-local"
            className="preline-card overflow-hidden"
          >
            {canShowSelfRegistration ? (
              <div className="border-b border-line bg-paper/70 p-3">
                <div
                  role="tablist"
                  aria-label="Authentication mode"
                  className="grid grid-cols-2 rounded-lg border border-line bg-well p-0.5"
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
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink'
                    }`}
                  >
                    {t.tabSignIn}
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
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink'
                    }`}
                  >
                    {t.tabRegister}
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
                      {t.localSignInTitle}
                    </h1>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      {capabilities.onboardingCompleted
                        ? t.localSignInSubtitle
                        : 'Sign in with your administrator email and password to complete initial workspace setup.'}
                    </p>
                  </div>

                  <div>
                    <label htmlFor="auth-login-email" className="ledger-label">
                      {t.workEmailLabel}
                    </label>
                    <input
                      id="auth-login-email"
                      data-testid="auth-login-email"
                      type="email"
                      autoComplete="email"
                      required
                      placeholder="you@organization.example"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      className="ledger-input"
                    />
                  </div>

                  <div>
                    <label htmlFor="auth-login-password" className="ledger-label">
                      {t.passwordLabel}
                    </label>
                    <div className="relative">
                      <input
                        id="auth-login-password"
                        data-testid="auth-login-password"
                        type={showLoginPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        required
                        placeholder={t.passwordPlaceholder}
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
                    className="ledger-btn-primary w-full py-2.5 text-[13px] font-semibold"
                  >
                    {submitting ? t.signInBusy : t.signInIdle}
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>

                  <div className="border-t border-line pt-4 text-center text-xs text-muted">
                    {canShowSelfRegistration ? (
                      <>
                        {t.needAccessPrompt}{' '}
                        <button
                          type="button"
                          onClick={() => switchTab('register')}
                          className="font-semibold text-plot hover:underline"
                        >
                          {t.createAccountLink}
                        </button>
                      </>
                    ) : (
                      <span data-testid="auth-admin-provisioned-note">
                        {t.adminProvisionedNote}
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
                      {t.registerTitle}
                    </h1>
                    <p className="mt-0.5 text-xs text-ink-secondary">{t.registerSubtitle}</p>
                  </div>

                  <div>
                    <label
                      htmlFor="auth-register-name"
                      className="mb-1.5 block text-xs font-medium text-ink-secondary"
                    >
                      {t.fullNameLabel}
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
                      {t.workEmailLabel}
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
                          : 'you@organization.example'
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
                        {t.allowedDomainsLabel}{' '}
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
                        {t.passwordLabel}
                      </label>
                      <span
                        className={`inline-flex items-center gap-1 font-mono-tabular text-[11px] ${
                          passwordMeetsLength ? 'text-status-healthy' : 'text-ink-muted'
                        }`}
                      >
                        {passwordMeetsLength ? <CheckCircle2 className="h-3 w-3" /> : null}
                        {registerPassword.length}
                        {t.charsCountSuffix}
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
                        placeholder={t.minCharsHint}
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
                      {t.teamLabel}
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
                        <option value="">{t.loadingTeams}</option>
                      ) : teams.length === 0 ? (
                        <option value="">{t.noActiveTeams}</option>
                      ) : (
                        teams.map((teamOpt) => (
                          <option key={teamOpt.teamId} value={teamOpt.teamId}>
                            {teamOpt.name} — {teamOpt.buName}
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
                        {t.inviteCodeLabel}
                      </label>
                      <input
                        id="auth-register-invite"
                        data-testid="auth-register-invite"
                        type="text"
                        required
                        autoComplete="off"
                        placeholder={t.inviteCodePlaceholder}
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
                    className="ledger-btn-primary w-full py-2.5 text-[13px] font-semibold"
                  >
                    <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                    {submitting ? t.registerSubmitBusy : t.registerSubmitIdle}
                  </button>

                  <div className="border-t border-line pt-4 text-center text-xs text-muted">
                    {t.alreadyHaveAccount}{' '}
                    <button
                      type="button"
                      onClick={() => switchTab('login')}
                      className="font-semibold text-plot hover:underline"
                    >
                      {t.signInInsteadLink}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </section>
        ) : null}
      </main>

      {/* Subtle Preline Footer */}
      <footer className="border-t border-line bg-card/70 py-3.5">
        <div className="mx-auto flex max-w-[960px] flex-wrap items-center justify-between gap-2 px-5 text-[11.5px] text-muted lg:px-8">
          <span>{t.footerSecurity}</span>
          <span className="font-mono-tabular">
            {formatAuthModeLabel(capabilities.authMode)} ·{' '}
            {formatIdpProviderLabel(capabilities.activeIdpProvider)}
          </span>
        </div>
      </footer>
    </div>
  );
}
