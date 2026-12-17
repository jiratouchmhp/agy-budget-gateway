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
  Clock,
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

  // Register state (only used in State C when allowLocalSelfRegistration === true)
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
    if (isDay0Setup) {
      document.title = `${t.day0Title} — Antigravity`;
    } else if (isEnterpriseSsoState) {
      document.title = `${t.ssoButtonPrefix} ${capabilities.oidcProviderLabel} — Antigravity`;
    } else {
      document.title =
        tab === 'register' && canShowSelfRegistration
          ? `${t.registerTitle} — Antigravity`
          : `${t.localSignInTitle} — Antigravity`;
    }
  }, [
    isDay0Setup,
    isEnterpriseSsoState,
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

  const headerBadgeLabel = isDay0Setup
    ? t.badgeInitialSetup
    : isEnterpriseSsoState
      ? t.badgeEnterpriseSso
      : formatAuthModeLabel(capabilities.authMode).toUpperCase();

  return (
    <div
      data-testid="auth-gate-page"
      className="flex min-h-screen flex-col justify-between bg-canvas text-ink-primary"
    >
      {/* Top Minimal Editorial Masthead */}
      <header className="border-b border-border bg-surface/85">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-5 lg:px-8">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-card shadow-2xs">
              <AntigravityLogo size={20} />
            </span>
            <div className="leading-tight">
              <span className="block text-[13.5px] font-semibold tracking-tight text-ink-primary">
                Antigravity
              </span>
              <span className="block text-[10.5px] font-medium text-ink-muted">
                {t.brandSubtitle}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <StatusTag label={headerBadgeLabel} tone="cobalt" mono />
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
        {/* STATE A — PRE-SETUP NEUTRAL GATE (!capabilities.onboardingCompleted) */}
        {/* ONB-09: Calm visitor message; admin sign-in tucked in disclosure  */}
        {/* ================================================================= */}
        {isDay0Setup ? (
          <section
            data-testid="auth-state-day0"
            className="ledger-surface overflow-hidden"
          >
            <div className="border-b border-border bg-surface-subtle/60 px-6 py-5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-blue-5 uppercase">
                  <Clock className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {t.badgeInitialSetup}
                </span>
              </div>
              <h1 className="mt-2.5 text-[19px] font-semibold tracking-tight text-ink-primary">
                {t.day0Title}
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                {t.day0Subtitle}
              </p>
            </div>

            <div className="space-y-5 p-6">
              <div className="rounded-lg border border-line bg-paper px-4 py-3 text-xs leading-relaxed text-mid">
                {t.day0Notice}
              </div>

              <details
                data-testid="day0-admin-signin-disclosure"
                open={Boolean(error)}
                className="group border-t border-border pt-4"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-ink-secondary transition-colors hover:text-ink-primary">
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5 text-ink-muted" strokeWidth={1.75} />
                    {t.day0AdminDisclosure}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 text-ink-muted transition-transform group-open:rotate-180" />
                </summary>

                <div className="mt-4 space-y-4 rounded-lg border border-border bg-surface-subtle/35 p-4">
                  <p className="text-[11.5px] leading-relaxed text-ink-secondary">
                    {t.day0AdminHint}
                  </p>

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
                    className="space-y-3.5"
                  >
                    <div>
                      <label htmlFor="auth-login-email" className="ledger-label">
                        {t.day0AdminEmailLabel}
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
                        {t.day0AdminPasswordLabel}
                      </label>
                      <div className="relative">
                        <input
                          id="auth-login-password"
                          data-testid="auth-login-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          autoComplete="current-password"
                          required
                          placeholder={t.day0AdminPasswordPlaceholder}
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
                      className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-plot bg-plot px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:border-blue-5 hover:bg-blue-5 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {submitting ? t.day0SubmitBusy : t.day0SubmitIdle}
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </form>
                </div>
              </details>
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
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-blue-5 uppercase">
                  <ShieldCheck className="h-3.5 w-3.5" />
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
              <h1 className="mt-2.5 text-[20px] font-semibold tracking-tight text-ink-primary">
                {t.ssoTitle}
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-ink-secondary">{t.ssoSubtitle}</p>
            </div>

            <div className="space-y-5 p-6">
              {!capabilities.oidcSsoReady ? (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/70 px-3.5 py-2.5 text-xs text-status-alert"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span className="leading-relaxed text-ink-primary">{t.ssoNotReadyNotice}</span>
                </div>
              ) : null}

              {hasMultiOidcSources ? (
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
                            ? 'flex w-full items-center justify-between gap-3 rounded-lg border border-plot bg-plot px-4 py-3 text-[13.5px] font-semibold text-white transition-colors hover:border-blue-5 hover:bg-blue-5'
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
              ) : (
                <a
                  href={oidcLoginUrl}
                  id="btn-oidc-sso-login"
                  data-testid="btn-oidc-sso-login"
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-plot bg-plot px-4 py-3 text-[13.5px] font-semibold text-white transition-colors hover:border-blue-5 hover:bg-blue-5"
                >
                  <Lock className="h-4 w-4" />
                  {t.ssoButtonPrefix} {capabilities.oidcProviderLabel}
                  <ArrowRight className="h-4 w-4" />
                </a>
              )}

              <div className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-secondary">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink-primary">{t.accessPolicyLabel}</span>
                  <span className="font-mono-tabular text-[10.5px] text-ink-muted">
                    {capabilities.unmappedUserPolicy === 'deny'
                      ? t.accessPolicyStrictTag
                      : t.accessPolicyJitTag}
                  </span>
                </div>
                <p className="mt-1">
                  {capabilities.unmappedUserPolicy === 'deny'
                    ? t.accessPolicyStrictDesc
                    : t.accessPolicyJitDesc}
                </p>
              </div>

              {!capabilities.bootstrapAdminRetired ? (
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
        {/* STATE C — STANDALONE LOCAL MODE (local_pilot | self_serve)        */}
        {/* ================================================================= */}
        {isStandaloneLocalState ? (
          <section
            data-testid="auth-state-local"
            className="ledger-surface overflow-hidden"
          >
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
                        ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)] ring-1 ring-border'
                        : 'text-ink-secondary hover:text-ink-primary'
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
                    <p className="mt-0.5 text-xs text-ink-secondary">{t.localSignInSubtitle}</p>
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
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-plot bg-plot px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:border-blue-5 hover:bg-blue-5 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {submitting ? t.signInBusy : t.signInIdle}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>

                  {isExternalIdp(capabilities.activeIdpProvider) && capabilities.oidcSsoReady ? (
                    <div className="space-y-2 border-t border-border pt-4">
                      {hasMultiOidcSources ? (
                        enabledOidcSources.map((src) => (
                          <a
                            key={src.sourceId}
                            href={`${oidcLoginUrl}?sourceId=${encodeURIComponent(src.sourceId)}`}
                            data-testid={`btn-oidc-sso-source-${src.sourceId}`}
                            className="ledger-btn-secondary w-full justify-center py-2 text-xs"
                          >
                            <Lock className="h-3.5 w-3.5 text-blue-5" />
                            {t.ssoButtonPrefix} {src.name}
                          </a>
                        ))
                      ) : (
                        <a
                          href={oidcLoginUrl}
                          data-testid="btn-oidc-sso-login"
                          className="ledger-btn-secondary w-full justify-center py-2 text-xs"
                        >
                          <Lock className="h-3.5 w-3.5 text-blue-5" />
                          {t.ssoButtonPrefix} {capabilities.oidcProviderLabel}
                        </a>
                      )}
                    </div>
                  ) : null}

                  <div className="border-t border-border pt-4 text-center text-xs text-ink-muted">
                    {canShowSelfRegistration ? (
                      <>
                        {t.needAccessPrompt}{' '}
                        <button
                          type="button"
                          onClick={() => switchTab('register')}
                          className="font-semibold text-blue-5 hover:underline"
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
                    className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-plot bg-plot px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:border-blue-5 hover:bg-blue-5 disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {submitting ? t.registerSubmitBusy : t.registerSubmitIdle}
                  </button>

                  <div className="border-t border-border pt-4 text-center text-xs text-ink-muted">
                    {t.alreadyHaveAccount}{' '}
                    <button
                      type="button"
                      onClick={() => switchTab('login')}
                      className="font-semibold text-blue-5 hover:underline"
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

      {/* Subtle Editorial Footer */}
      <footer className="border-t border-border bg-surface/50 py-3.5">
        <div className="mx-auto flex max-w-[960px] flex-wrap items-center justify-between gap-2 px-5 text-[11.5px] text-ink-muted lg:px-8">
          <span>{t.footerSecurity}</span>
          {!isDay0Setup ? (
            <span className="font-mono-tabular">
              {formatAuthModeLabel(capabilities.authMode)} ·{' '}
              {formatIdpProviderLabel(capabilities.activeIdpProvider)}
            </span>
          ) : null}
        </div>
      </footer>
    </div>
  );
}
