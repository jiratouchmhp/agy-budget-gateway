import { useEffect, useMemo, useState } from 'react';
import type { AuthSessionResponse, IdpProvider, OpsCapabilities } from '@agy/shared';
import { ChevronDown, KeyRound, LifeBuoy, ShieldCheck, UserPlus, X } from 'lucide-react';
import { AuthCard, AuthShell } from '../components/auth/AuthShell';
import { LoginForm } from '../components/auth/LoginForm';
import { RegisterForm } from '../components/auth/RegisterForm';
import { SsoButtons } from '../components/auth/SsoButtons';
import { urlAuthErrorNotice } from '../components/auth/urlErrors';
import { Callout } from '../components/ui/Callout';
import { InfoButton } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { useSlider } from '../components/ui/motion';
import { linkClass } from '../components/ui/Page';
import { usePortalLocale } from '../i18n/portalCopy';
import { cn } from '../utils/cn';
import { formatAuthModeLabel, formatIdpProviderLabel } from '../utils/format';

type AuthTab = 'login' | 'register';

interface AuthGatePageProps {
  capabilities: OpsCapabilities;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
}

function isExternalIdp(provider: IdpProvider): boolean {
  return provider === 'gcp_cloud_identity' || provider === 'entra_id' || provider === 'generic_oidc';
}

/** `?auth_error=` and `?email=` that the server adds when company sign-in did not work. */
function readUrlError(): { code: string; email: string | null } | null {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('auth_error')?.trim();
  return code ? { code, email: params.get('email')?.trim() || null } : null;
}

export function AuthGatePage({ capabilities, onAuthenticated }: AuthGatePageProps) {
  const { locale, setLocale, copy } = usePortalLocale();
  const t = copy.authGate;

  // Exactly one of three: company sign-in only, company sign-in plus passwords, or passwords only.
  const ssoOnly = capabilities.authMode === 'gcp_identity' || capabilities.bootstrapAdminRetired === true;
  const both = !ssoOnly && capabilities.oidcSsoReady === true;
  const passwordsOnly = !ssoOnly && !both;

  const allowEmergency =
    (capabilities as OpsCapabilities & { allowBootstrapRecovery?: boolean }).allowBootstrapRecovery === true;
  const canRegister =
    passwordsOnly &&
    capabilities.allowLocalSelfRegistration === true &&
    capabilities.onboardingCompleted === true &&
    !isExternalIdp(capabilities.activeIdpProvider);

  const [tab, setTab] = useState<AuthTab>('login');
  const registering = canRegister && tab === 'register';

  const [urlError, setUrlError] = useState(readUrlError);
  const notice = useMemo(() => (urlError ? urlAuthErrorNotice(urlError.code, urlError.email, t) : null), [urlError, t]);

  const title = registering ? t.registerTitle : ssoOnly ? t.ssoTitle : t.localSignInTitle;
  useEffect(() => {
    document.title = `${title} · Antigravity FinOps`;
  }, [title]);

  function dismissUrlError() {
    setUrlError(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('auth_error');
    url.searchParams.delete('email');
    window.history.replaceState({}, '', url.toString());
  }

  const settingUp = !capabilities.onboardingCompleted;
  const setupChip = settingUp ? <Chip tone="blue">{t.badgeInitialSetup}</Chip> : null;

  const policy =
    capabilities.roleManagementMode === 'platform_managed'
      ? { tag: t.accessPolicyPlatformTag, detail: t.accessPolicyPlatformDesc }
      : capabilities.unmappedUserPolicy === 'deny'
        ? { tag: t.accessPolicyStrictTag, detail: t.accessPolicyStrictDesc }
        : { tag: t.accessPolicyJitTag, detail: t.accessPolicyJitDesc };

  return (
    <AuthShell
      testId="auth-gate-page"
      locale={locale}
      onLocaleChange={setLocale}
      footer={
        <>
          <span>{t.footerSecurity}</span>
          <span>
            {[...new Set([formatAuthModeLabel(capabilities.authMode), formatIdpProviderLabel(capabilities.activeIdpProvider)])].join(' · ')}
          </span>
        </>
      }
    >
      {notice ? (
        <Callout
          tone={notice.tone}
          alert
          testId="auth-url-error-banner"
          title={notice.title}
          action={
            <button
              type="button"
              aria-label={copy.common.close}
              onClick={dismissUrlError}
              className="-my-2 -mr-2 grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-card/60 hover:text-ink"
            >
              <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
            </button>
          }
        >
          <p>{notice.detail}</p>
          <p className="text-mid">{notice.action}</p>
        </Callout>
      ) : null}

      {ssoOnly ? (
        <AuthCard testId="auth-state-sso" icon={ShieldCheck} title={t.ssoTitle} detail={t.ssoSubtitle} chip={setupChip}>
          {!capabilities.oidcSsoReady && capabilities.authMode !== 'gcp_identity' ? (
            <Callout tone="warn" alert>
              {t.ssoNotReadyNotice}
            </Callout>
          ) : null}
          <SsoButtons capabilities={capabilities} copy={copy} />
          <div className="flex items-center justify-between gap-2 border-t border-line pt-4 text-small">
            <span className="text-mid">{t.accessPolicyLabel}</span>
            <span className="flex min-w-0 items-center gap-1">
              <Chip>{policy.tag}</Chip>
              <InfoButton label={t.accessPolicyLabel} text={policy.detail} />
            </span>
          </div>
          {allowEmergency ? (
            <details data-testid="break-glass-recovery" className="group border-t border-line pt-2">
              <summary className="-mx-2 flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-lg px-2 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink [&::-webkit-details-marker]:hidden">
                <LifeBuoy className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                {t.breakGlassTitle}
                <ChevronDown
                  className="ml-auto size-4 transition-transform duration-200 group-open:rotate-180"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </summary>
              <div className="space-y-4 pt-3">
                <p className="text-small text-mid">{t.breakGlassDesc}</p>
                <LoginForm copy={copy} onAuthenticated={onAuthenticated} emergency />
              </div>
            </details>
          ) : null}
        </AuthCard>
      ) : null}

      {both ? (
        <AuthCard
          testId="auth-state-hybrid"
          icon={ShieldCheck}
          title={t.ssoTitle}
          detail={settingUp ? t.hybridSetupSubtitle : t.ssoSubtitle}
          chip={setupChip}
        >
          <SsoButtons capabilities={capabilities} copy={copy} />
          <div className="flex items-center gap-3 text-caption text-muted" role="separator">
            <span className="flex-1 border-t border-line" />
            {t.orLocalAccount}
            <span className="flex-1 border-t border-line" />
          </div>
          <LoginForm copy={copy} onAuthenticated={onAuthenticated} />
        </AuthCard>
      ) : null}

      {passwordsOnly ? (
        <AuthCard
          testId="auth-state-local"
          icon={registering ? UserPlus : KeyRound}
          title={title}
          detail={registering ? t.registerSubtitle : settingUp ? t.localSetupSubtitle : t.localSignInSubtitle}
          chip={setupChip}
        >
          {canRegister ? (
            <AuthTabs
              value={tab}
              onChange={setTab}
              label={t.tabSignIn}
              options={[
                { id: 'login', label: t.tabSignIn },
                { id: 'register', label: t.tabRegister },
              ]}
            />
          ) : null}
          {registering ? (
            <>
              <RegisterForm copy={copy} capabilities={capabilities} onAuthenticated={onAuthenticated} />
              <p className="border-t border-line pt-4 text-center text-small text-muted">
                {t.alreadyHaveAccount}{' '}
                <button type="button" onClick={() => setTab('login')} className={linkClass}>
                  {t.signInInsteadLink}
                </button>
              </p>
            </>
          ) : (
            <LoginForm copy={copy} onAuthenticated={onAuthenticated} primary>
              <p className="border-t border-line pt-4 text-center text-small text-muted">
                {canRegister ? (
                  <>
                    {t.needAccessPrompt}{' '}
                    <button type="button" onClick={() => setTab('register')} className={linkClass}>
                      {t.createAccountLink}
                    </button>
                  </>
                ) : (
                  <span data-testid="auth-admin-provisioned-note">{t.adminProvisionedNote}</span>
                )}
              </p>
            </LoginForm>
          )}
        </AuthCard>
      ) : null}
    </AuthShell>
  );
}

/** Two tabs of equal width with a mark that slides from one to the other. */
function AuthTabs({
  value,
  onChange,
  options,
  label,
}: {
  value: AuthTab;
  onChange: (tab: AuthTab) => void;
  options: ReadonlyArray<{ id: AuthTab; label: string }>;
  label: string;
}) {
  const { ref, box } = useSlider<HTMLDivElement>('[aria-selected="true"]', value);
  return (
    <div ref={ref} role="tablist" aria-label={label} className="relative flex rounded-[10px] bg-well p-[3px]">
      {box ? (
        <span
          aria-hidden="true"
          style={{ left: box.left, width: box.width }}
          className="absolute inset-y-[3px] rounded-[7px] bg-card shadow-[var(--shadow-ledger)] transition-[left,width] duration-200 ease-smooth dark:bg-line-strong"
        />
      ) : null}
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="tab"
          id={`auth-tab-${o.id}`}
          data-testid={`auth-tab-${o.id}`}
          aria-selected={o.id === value}
          onClick={() => onChange(o.id)}
          className={cn(
            'relative z-[1] min-h-10 flex-1 rounded-[7px] px-3 text-small font-medium transition-colors focus-visible:-outline-offset-2 sm:min-h-8',
            o.id === value ? 'text-ink' : 'text-mid hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
