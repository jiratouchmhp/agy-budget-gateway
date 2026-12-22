import React, { useEffect, useMemo, useState } from 'react';
import type {
  AuthSessionResponse,
  IdpProvider,
  OpsCapabilities,
  PublicTeamOption,
} from '@agy/shared';
import {
  AlertCircle,
  ChevronDown,
  Eye,
  EyeOff,
  X,
} from 'lucide-react';
import {
  getAuthTeams,
  getOidcLoginUrl,
  loginUser,
  registerUser,
} from '../api/client';
import { ThemeSegmentedToggle } from '../components/ThemeProvider';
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

  // Three mutually exclusive sign-in states:
  // 1) IdP-Enforced: bootstrapAdminRetired === true or authMode === 'gcp_identity'
  // 2) Hybrid Transition: oidcSsoReady && !bootstrapAdminRetired
  // 3) Standalone Local: !oidcSsoReady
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

  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  const [teams, setTeams] = useState<PublicTeamOption[]>([]);
  const [loadingTeams, setLoadingTeams] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [registerPassword, setRegisterPassword] = useState('');
  const [showRegisterPassword, setShowRegisterPassword] = useState(false);
  const [teamId, setTeamId] = useState('');
  const [inviteCode, setInviteCode] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isIdpEnforced) {
      document.title = `${t.ssoTitle} · Antigravity FinOps`;
    } else if (isHybridTransition) {
      document.title = `${t.localSignInTitle} · Antigravity FinOps`;
    } else {
      document.title =
        tab === 'register' && canShowSelfRegistration
          ? `${t.registerTitle} · Antigravity FinOps`
          : `${t.localSignInTitle} · Antigravity FinOps`;
    }
  }, [isIdpEnforced, isHybridTransition, tab, canShowSelfRegistration, t]);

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

  function renderSsoButtons() {
    if (hasMultiOidcSources) {
      return (
        <div className="space-y-2.5" data-testid="multi-oidc-signin-list">
          {enabledOidcSources.map((src, index) => {
            const sourceLoginUrl = `${oidcLoginUrl}?sourceId=${encodeURIComponent(src.sourceId)}`;
            const isPrimaryBtn = src.isPrimary || index === 0;
            const subline =
              src.allowedDomains.length > 0
                ? src.allowedDomains.map((d) => `@${d}`).join(', ')
                : formatIdpProviderLabel(src.provider);
            return (
              <a
                key={src.sourceId}
                href={sourceLoginUrl}
                id={isPrimaryBtn ? 'btn-oidc-sso-login' : `btn-oidc-sso-login-${src.sourceId}`}
                data-testid={`btn-oidc-sso-source-${src.sourceId}`}
                className={
                  isPrimaryBtn
                    ? 'ledger-btn-primary w-full justify-between px-4 py-2.5 text-left text-body'
                    : 'ledger-btn-secondary w-full justify-between px-4 py-2.5 text-left text-body'
                }
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {t.ssoButtonPrefix} {src.name}
                  </span>
                  <span
                    className={`block truncate font-mono-tabular text-caption font-normal ${
                      isPrimaryBtn ? 'text-white' : 'text-muted'
                    }`}
                  >
                    {subline}
                  </span>
                </span>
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
        className="ledger-btn-primary w-full py-2.5 text-body"
      >
        {t.ssoButtonPrefix} {capabilities.oidcProviderLabel}
      </a>
    );
  }

  return (
    <div
      data-testid="auth-gate-page"
      className="flex min-h-screen flex-col justify-between bg-canvas text-ink"
    >
      {/* Minimal hairline header */}
      <header className="border-b border-line bg-card">
        <div className="mx-auto flex h-14 max-w-[960px] items-center justify-between gap-3 px-4 sm:px-8">
          <div className="min-w-0">
            <span className="text-lead font-semibold tracking-[-0.01em] text-ink">
              Antigravity <span className="font-medium text-muted">FinOps</span>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ThemeSegmentedToggle size="sm" />
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
          </div>
        </div>
      </header>

      {/* Centered single-focus main */}
      <main className="mx-auto flex w-full max-w-[440px] flex-1 flex-col justify-center px-4 py-10 sm:px-6">
        {/* Actionable URL ?auth_error= banner */}
        {urlNotice ? (
          <div
            role="alert"
            data-testid="auth-url-error-banner"
            className={`mb-6 rounded-xl border p-4 text-small ${
              urlNotice.tone === 'alert'
                ? 'border-status-alert-border bg-status-alert-bg text-ink'
                : 'border-status-blocked-border bg-status-blocked-bg text-ink'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <p
                  className={`font-semibold ${
                    urlNotice.tone === 'alert' ? 'text-status-alert' : 'text-status-blocked'
                  }`}
                >
                  {urlNotice.title}
                </p>
                <p className="text-body text-ink">{urlNotice.detail}</p>
                <p className="text-small text-mid">{urlNotice.action}</p>
              </div>
              <button
                type="button"
                aria-label={copy.common.close}
                onClick={dismissUrlNotice}
                className="rounded-lg p-1 text-mid hover:bg-card/60 hover:text-ink"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : null}

        {/* STATE C — IDP-ENFORCED */}
        {isIdpEnforced ? (
          <section data-testid="auth-state-sso" className="space-y-6">
            <div>
              <h1 className="text-display font-semibold text-ink">{t.ssoTitle}</h1>
              <p className="mt-1.5 text-body text-mid">{t.ssoSubtitle}</p>
            </div>

            {!capabilities.oidcSsoReady && capabilities.authMode !== 'gcp_identity' ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg px-3.5 py-3 text-small text-ink"
              >
                <AlertCircle
                  className="mt-0.5 size-4 shrink-0 text-status-alert"
                  aria-hidden="true"
                />
                <span>{t.ssoNotReadyNotice}</span>
              </div>
            ) : null}

            {capabilities.authMode === 'gcp_identity' && !capabilities.oidcSsoReady ? (
              <button
                type="button"
                id="btn-oidc-sso-login"
                data-testid="btn-oidc-sso-login"
                onClick={() => window.location.reload()}
                className="ledger-btn-primary w-full py-2.5 text-body"
              >
                {t.ssoButtonPrefix} {formatIdpProviderLabel('gcp_cloud_identity')}
              </button>
            ) : (
              renderSsoButtons()
            )}

            <div className="border-t border-line pt-4 text-small text-mid">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium text-ink">{t.accessPolicyLabel}</span>
                <span className="text-caption text-muted">
                  {isPlatformManagedRoles
                    ? t.accessPolicyPlatformTag
                    : capabilities.unmappedUserPolicy === 'deny'
                      ? t.accessPolicyStrictTag
                      : t.accessPolicyJitTag}
                </span>
              </div>
              <p className="mt-1">
                {isPlatformManagedRoles
                  ? t.accessPolicyPlatformDesc
                  : capabilities.unmappedUserPolicy === 'deny'
                    ? t.accessPolicyStrictDesc
                    : t.accessPolicyJitDesc}
              </p>
            </div>

            {allowExplicitBreakGlass ? (
              <details
                data-testid="break-glass-recovery"
                className="group border-t border-line pt-4"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between text-small font-medium text-mid hover:text-ink">
                  <span>{t.breakGlassTitle}</span>
                  <ChevronDown
                    className="size-4 transition-transform group-open:rotate-180"
                    aria-hidden="true"
                  />
                </summary>

                <form
                  onSubmit={handleLoginSubmit}
                  data-testid="auth-login-form"
                  className="mt-4 space-y-4"
                >
                  <p className="text-small text-mid">{t.breakGlassDesc}</p>

                  {error ? (
                    <div
                      role="alert"
                      data-testid="auth-error-banner"
                      className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
                    >
                      {error}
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
                      placeholder="admin@company.example"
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
                        aria-label={
                          showLoginPassword ? copy.common.hidePassword : copy.common.showPassword
                        }
                        className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-ink"
                      >
                        {showLoginPassword ? (
                          <EyeOff className="size-4" aria-hidden="true" />
                        ) : (
                          <Eye className="size-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    id="btn-auth-login"
                    data-testid="btn-auth-login"
                    disabled={submitting}
                    className="ledger-btn-secondary w-full py-2.5 text-body"
                  >
                    {submitting ? t.breakGlassSubmitBusy : t.breakGlassSubmitIdle}
                  </button>
                </form>
              </details>
            ) : null}
          </section>
        ) : null}

        {/* STATE B — HYBRID TRANSITION (SSO primary + direct local sign-in) */}
        {isHybridTransition ? (
          <section data-testid="auth-state-hybrid" className="space-y-6">
            <div>
              <h1 className="text-display font-semibold text-ink">{t.ssoTitle}</h1>
              <p className="mt-1.5 text-body text-mid">
                {capabilities.onboardingCompleted ? t.ssoSubtitle : t.hybridSetupSubtitle}
              </p>
            </div>

            {renderSsoButtons()}

            <div className="relative flex items-center" role="separator">
              <div className="flex-1 border-t border-line" />
              <span className="px-3 text-caption text-muted">{t.orLocalAccount}</span>
              <div className="flex-1 border-t border-line" />
            </div>

            {error ? (
              <div
                role="alert"
                data-testid="auth-error-banner"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
              >
                {error}
              </div>
            ) : null}

            <form
              onSubmit={handleLoginSubmit}
              data-testid="auth-login-form"
              className="space-y-4"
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
                  placeholder="you@company.example"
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
                    aria-label={
                      showLoginPassword ? copy.common.hidePassword : copy.common.showPassword
                    }
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-ink"
                  >
                    {showLoginPassword ? (
                      <EyeOff className="size-4" aria-hidden="true" />
                    ) : (
                      <Eye className="size-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                id="btn-auth-login"
                data-testid="btn-auth-login"
                disabled={submitting}
                className="ledger-btn-secondary w-full py-2.5 text-body"
              >
                {submitting ? t.signInBusy : t.signInIdle}
              </button>
            </form>
          </section>
        ) : null}

        {/* STATE A — STANDALONE LOCAL */}
        {isStandaloneLocal ? (
          <section data-testid="auth-state-local" className="space-y-6">
            <div>
              <h1 className="text-display font-semibold text-ink">
                {tab === 'register' && canShowSelfRegistration
                  ? t.registerTitle
                  : t.localSignInTitle}
              </h1>
              <p className="mt-1.5 text-body text-mid">
                {tab === 'register' && canShowSelfRegistration
                  ? t.registerSubtitle
                  : capabilities.onboardingCompleted
                    ? t.localSignInSubtitle
                    : t.localSetupSubtitle}
              </p>
            </div>

            {canShowSelfRegistration ? (
              <div
                role="tablist"
                aria-label={t.tabSignIn}
                className="flex gap-6 border-b border-line"
              >
                <button
                  type="button"
                  id="auth-tab-login"
                  data-testid="auth-tab-login"
                  role="tab"
                  aria-selected={tab === 'login'}
                  onClick={() => switchTab('login')}
                  className={`-mb-px border-b-2 pt-1 pb-2.5 text-body font-medium transition-colors ${
                    tab === 'login'
                      ? 'border-plot text-ink'
                      : 'border-transparent text-mid hover:text-ink'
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
                  className={`-mb-px border-b-2 pt-1 pb-2.5 text-body font-medium transition-colors ${
                    tab === 'register'
                      ? 'border-plot text-ink'
                      : 'border-transparent text-mid hover:text-ink'
                  }`}
                >
                  {t.tabRegister}
                </button>
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                data-testid="auth-error-banner"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
              >
                {error}
              </div>
            ) : null}

            {tab === 'login' || !canShowSelfRegistration ? (
              <form
                onSubmit={handleLoginSubmit}
                data-testid="auth-login-form"
                className="space-y-4"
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
                    placeholder="you@company.example"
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
                      aria-label={
                        showLoginPassword ? copy.common.hidePassword : copy.common.showPassword
                      }
                      className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-ink"
                    >
                      {showLoginPassword ? (
                        <EyeOff className="size-4" aria-hidden="true" />
                      ) : (
                        <Eye className="size-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  id="btn-auth-login"
                  data-testid="btn-auth-login"
                  disabled={submitting}
                  className="ledger-btn-primary w-full py-2.5 text-body"
                >
                  {submitting ? t.signInBusy : t.signInIdle}
                </button>

                <div className="border-t border-line pt-4 text-center text-small text-muted">
                  {canShowSelfRegistration ? (
                    <>
                      {t.needAccessPrompt}{' '}
                      <button
                        type="button"
                        onClick={() => switchTab('register')}
                        className="font-medium text-plot hover:underline"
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
                  <label htmlFor="auth-register-name" className="ledger-label">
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
                  <label htmlFor="auth-register-email" className="ledger-label">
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
                        : 'you@company.example'
                    }
                    value={registerEmail}
                    onChange={(e) => setRegisterEmail(e.target.value)}
                    className="ledger-input"
                  />
                  {capabilities.selfServeAllowedDomains.length > 0 ? (
                    <p data-testid="auth-domain-hint" className="ledger-hint">
                      {t.allowedDomainsLabel}{' '}
                      <span className="font-mono-tabular text-mid">
                        {capabilities.selfServeAllowedDomains.map((d) => `@${d}`).join(', ')}
                      </span>
                    </p>
                  ) : null}
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label
                      htmlFor="auth-register-password"
                      className="text-caption font-medium text-mid"
                    >
                      {t.passwordLabel}
                    </label>
                    <span
                      className={`font-mono-tabular text-caption ${
                        passwordMeetsLength ? 'text-positive' : 'text-muted'
                      }`}
                    >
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
                      aria-label={
                        showRegisterPassword ? copy.common.hidePassword : copy.common.showPassword
                      }
                      className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1.5 text-muted hover:text-ink"
                    >
                      {showRegisterPassword ? (
                        <EyeOff className="size-4" aria-hidden="true" />
                      ) : (
                        <Eye className="size-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <div>
                  <label htmlFor="auth-register-team" className="ledger-label">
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
                    <label htmlFor="auth-register-invite" className="ledger-label">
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
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                ) : null}

                <button
                  type="submit"
                  id="btn-auth-register"
                  data-testid="btn-auth-register"
                  disabled={submitting || loadingTeams || teams.length === 0}
                  className="ledger-btn-primary w-full py-2.5 text-body"
                >
                  {submitting ? t.registerSubmitBusy : t.registerSubmitIdle}
                </button>

                <div className="border-t border-line pt-4 text-center text-small text-muted">
                  {t.alreadyHaveAccount}{' '}
                  <button
                    type="button"
                    onClick={() => switchTab('login')}
                    className="font-medium text-plot hover:underline"
                  >
                    {t.signInInsteadLink}
                  </button>
                </div>
              </form>
            )}
          </section>
        ) : null}
      </main>

      {/* Subtle footer */}
      <footer className="border-t border-line bg-card py-3.5">
        <div className="mx-auto flex max-w-[960px] flex-wrap items-center justify-between gap-2 px-4 text-caption text-muted sm:px-8">
          <span>{t.footerSecurity}</span>
          <span>
            {formatAuthModeLabel(capabilities.authMode)} ·{' '}
            {formatIdpProviderLabel(capabilities.activeIdpProvider)}
          </span>
        </div>
      </footer>
    </div>
  );
}
