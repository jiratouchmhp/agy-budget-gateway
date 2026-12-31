import { useEffect, useMemo, useState } from 'react';
import {
  formatPageTitle,
  type AuthDiscoverResponse,
  type AuthLoginMethodProvider,
  type AuthPostureMode,
  type AuthSessionResponse,
  type OpsCapabilities,
  type PublicLoginMethodsResponse,
} from '@agy/shared';
import {
  ArrowLeft,
  ChevronDown,
  KeyRound,
  Laptop,
  LifeBuoy,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  X,
} from 'lucide-react';
import { buildSsoStartUrl, getAuthMethods, getOidcLoginUrl, getSamlLoginUrl } from '../api/client';
import { AuthCard, AuthShell } from '../components/auth/AuthShell';
import { HrdEmailForm } from '../components/auth/HrdEmailForm';
import { LoginForm } from '../components/auth/LoginForm';
import { RegisterForm } from '../components/auth/RegisterForm';
import { SsoButtons } from '../components/auth/SsoButtons';
import { urlAuthErrorNotice } from '../components/auth/urlErrors';
import { Callout } from '../components/ui/Callout';
import { InfoButton } from '../components/ui/Card';
import { Chip } from '../components/ui/Chip';
import { useSlider } from '../components/ui/motion';
import { linkClass } from '../components/ui/Page';
import {
  buildDeviceApprovalReturnTo,
  isDeviceApprovalUrl,
  readDeviceApproval,
} from '../deviceApproval';
import { usePortalLocale } from '../i18n/portalCopy';
import { buildSafeReturnTo } from '../routes';
import { cn } from '../utils/cn';
import { formatAuthModeLabel, formatIdpProviderLabel } from '../utils/format';

type AuthTab = 'login' | 'register';

interface AuthGatePageProps {
  capabilities: OpsCapabilities;
  authMethods?: PublicLoginMethodsResponse | null;
  onAuthenticated: (session: AuthSessionResponse) => Promise<void> | void;
  /** Optional callback when leaving break-glass mode back to IAP sign-in. */
  onExitBreakGlass?: () => void;
}

/** `?auth_error=` and `?email=` that the server adds when company sign-in did not work. */
function readUrlError(): { code: string; email: string | null } | null {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('auth_error')?.trim();
  return code ? { code, email: params.get('email')?.trim() || null } : null;
}

function hasQueryFlag(name: string): boolean {
  const value = (new URLSearchParams(window.location.search).get(name) ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

function deriveFallbackMethods(capabilities: OpsCapabilities): PublicLoginMethodsResponse {
  const ssoSources = capabilities.enabledSsoSources;
  const oidcSources = capabilities.enabledOidcSources ?? [];

  const providers: AuthLoginMethodProvider[] =
    ssoSources && ssoSources.length > 0
      ? ssoSources.map((s) => ({
          sourceId: s.sourceId,
          name: s.name,
          provider: s.provider,
          protocol: s.protocol,
          isPrimary: s.isPrimary,
          startUrl: s.startUrl,
          domainCount: s.allowedDomains?.length ?? 0,
        }))
      : oidcSources.length > 0
        ? oidcSources.map((s) => {
            const isSaml = s.provider === 'saml_sso';
            return {
              sourceId: s.sourceId,
              name: s.name,
              provider: s.provider,
              protocol: isSaml ? ('saml' as const) : ('oidc' as const),
              isPrimary: s.isPrimary,
              startUrl: isSaml
                ? getSamlLoginUrl({ sourceId: s.sourceId })
                : getOidcLoginUrl({ sourceId: s.sourceId }),
              domainCount: s.allowedDomains?.length ?? 0,
            };
          })
        : capabilities.oidcSsoReady
          ? [
              {
                sourceId: 'primary',
                name:
                  capabilities.oidcProviderLabel ||
                  formatIdpProviderLabel(capabilities.activeIdpProvider),
                provider: capabilities.activeIdpProvider,
                protocol: capabilities.activeIdpProvider === 'saml_sso' ? 'saml' : 'oidc',
                isPrimary: true,
                startUrl:
                  capabilities.activeIdpProvider === 'saml_sso'
                    ? getSamlLoginUrl()
                    : getOidcLoginUrl(),
                domainCount: 0,
              },
            ]
          : [];

  const iapProtected = capabilities.iapProtected === true || capabilities.authMode === 'gcp_identity';
  const localAuthEnabled =
    capabilities.localAuthEnabled ?? (!iapProtected && capabilities.bootstrapAdminRetired !== true);
  const authPosture: AuthPostureMode =
    capabilities.authPosture ??
    (iapProtected
      ? 'iap_enforced'
      : !localAuthEnabled
        ? 'idp_only'
        : providers.length > 0
          ? 'hybrid'
          : 'platform_only');

  return {
    authPosture,
    localAuthEnabled,
    allowSelfRegistration: capabilities.allowLocalSelfRegistration === true && localAuthEnabled,
    onboardingCompleted: capabilities.onboardingCompleted,
    autoRedirectSso: capabilities.autoRedirectSso === true,
    iapProtected,
    breakGlassAvailable: capabilities.allowBootstrapRecovery === true,
    hrdEnabled: providers.filter((p) => p.domainCount > 0).length >= 2,
    providers,
    deviceFlowSupported: true,
  };
}

export function AuthGatePage({
  capabilities,
  authMethods: initialAuthMethods = null,
  onAuthenticated,
  onExitBreakGlass,
}: AuthGatePageProps) {
  const { locale, setLocale, copy } = usePortalLocale();
  const t = copy.authGate;
  const th = locale === 'th';

  const fallbackMethods = useMemo(() => deriveFallbackMethods(capabilities), [capabilities]);
  const [liveMethods, setLiveMethods] = useState<PublicLoginMethodsResponse | null>(
    initialAuthMethods,
  );
  const [methodsLoaded, setMethodsLoaded] = useState(Boolean(initialAuthMethods));

  useEffect(() => {
    if (initialAuthMethods) {
      setLiveMethods(initialAuthMethods);
      setMethodsLoaded(true);
    }
  }, [initialAuthMethods]);

  useEffect(() => {
    let active = true;
    void getAuthMethods()
      .then((res) => {
        if (!active) return;
        setLiveMethods(res);
      })
      .catch(() => {
        // Keep fallback derived from capabilities if `/api/v1/auth/methods` is unavailable.
      })
      .finally(() => {
        if (active) setMethodsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const methods = liveMethods ?? fallbackMethods;
  const sortedProviders = useMemo(
    () =>
      [...methods.providers].sort(
        (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name),
      ),
    [methods.providers],
  );

  // Device approval context (`/device?enrollmentId=...` or `/?mode=approve-device&...`)
  const pendingDevice = useMemo(() => readDeviceApproval(), []);
  const isDeviceFlow = useMemo(
    () => isDeviceApprovalUrl() || pendingDevice !== null,
    [pendingDevice],
  );
  const returnTo = useMemo(() => {
    const fromUrl = buildSafeReturnTo(window.location.pathname, window.location.search);
    if (fromUrl) return fromUrl;
    return buildDeviceApprovalReturnTo(pendingDevice);
  }, [pendingDevice]);

  const [urlError, setUrlError] = useState(readUrlError);
  const [noRedirect, setNoRedirect] = useState(() => hasQueryFlag('no_redirect'));
  const [breakGlassOpen, setBreakGlassOpen] = useState(() => hasQueryFlag('breakglass'));
  const [tab, setTab] = useState<AuthTab>('login');

  // Multi-IdP HRD interactive state
  const [hrdLocalEmail, setHrdLocalEmail] = useState<string | null>(null);
  const [hrdChooseEmail, setHrdChooseEmail] = useState<string | null>(null);
  const [hrdRedirecting, setHrdRedirecting] = useState<AuthLoginMethodProvider | null>(null);
  const [showLocalUnderMulti, setShowLocalUnderMulti] = useState(false);
  const [showAllProviders, setShowAllProviders] = useState(sortedProviders.length <= 4);

  const notice = useMemo(
    () => (urlError ? urlAuthErrorNotice(urlError.code, urlError.email, t, locale) : null),
    [urlError, t, locale],
  );

  const breakGlassActive = methods.breakGlassAvailable && breakGlassOpen;
  const isMultiIdp = sortedProviders.length >= 2;
  const showHrdForm = isMultiIdp && methods.hrdEnabled;
  const ssoOnly =
    !breakGlassActive &&
    (methods.authPosture === 'idp_only' ||
      methods.authPosture === 'iap_enforced' ||
      !methods.localAuthEnabled);
  const hybrid = !breakGlassActive && !ssoOnly && sortedProviders.length > 0;
  const platformOnly = !breakGlassActive && !ssoOnly && !hybrid;

  const canRegister =
    platformOnly &&
    methods.allowSelfRegistration === true &&
    methods.localAuthEnabled === true &&
    methods.onboardingCompleted === true;
  const registering = canRegister && tab === 'register';

  // Scenario 4: Automatic redirect on single-IdP `idp_only` when `autoRedirectSso` is enabled.
  const singleAutoProvider =
    methodsLoaded &&
    ssoOnly &&
    methods.authPosture === 'idp_only' &&
    methods.autoRedirectSso === true &&
    sortedProviders.length === 1 &&
    sortedProviders[0].protocol !== 'iap' &&
    !noRedirect &&
    !breakGlassActive &&
    !urlError
      ? sortedProviders[0]
      : null;

  const autoRedirectHref = useMemo(
    () => (singleAutoProvider ? buildSsoStartUrl(singleAutoProvider.startUrl, { returnTo }) : null),
    [singleAutoProvider, returnTo],
  );

  useEffect(() => {
    if (!autoRedirectHref) return;
    const timer = window.setTimeout(() => {
      window.location.assign(autoRedirectHref);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [autoRedirectHref]);

  const title = breakGlassActive
    ? t.breakGlassTitle
    : registering
      ? t.registerTitle
      : ssoOnly
        ? t.ssoTitle
        : t.localSignInTitle;

  useEffect(() => {
    document.title = formatPageTitle(title);
  }, [title]);

  function dismissUrlError() {
    setUrlError(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('auth_error');
    url.searchParams.delete('email');
    window.history.replaceState({}, '', url.toString());
  }

  function cancelAutoRedirect() {
    setNoRedirect(true);
    const url = new URL(window.location.href);
    url.searchParams.set('no_redirect', '1');
    window.history.replaceState({}, '', url.toString());
  }

  function openBreakGlass() {
    setBreakGlassOpen(true);
    const url = new URL(window.location.href);
    url.searchParams.set('breakglass', '1');
    window.history.replaceState({}, '', url.toString());
  }

  function closeBreakGlass() {
    setBreakGlassOpen(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('breakglass');
    window.history.replaceState({}, '', url.toString());
    if (methods.iapProtected && onExitBreakGlass) {
      onExitBreakGlass();
    }
  }

  function handleHrdDiscovered(email: string, result: AuthDiscoverResponse) {
    if (result.strategy === 'sso' && result.provider) {
      setHrdChooseEmail(null);
      setHrdLocalEmail(null);
      setHrdRedirecting(result.provider);
      if (result.provider.protocol === 'iap') {
        window.location.assign(window.location.href);
      } else {
        const target = buildSsoStartUrl(result.provider.startUrl, {
          returnTo,
          loginHint: email,
        });
        window.location.assign(target);
      }
      return;
    }
    if (result.strategy === 'local' && methods.localAuthEnabled) {
      setHrdChooseEmail(null);
      setHrdLocalEmail(email);
      setShowLocalUnderMulti(true);
      return;
    }
    // `choose` (or `local` when local auth is off): highlight explicit provider buttons with hint
    setHrdLocalEmail(null);
    setHrdChooseEmail(email);
    setShowAllProviders(true);
  }

  const settingUp = !methods.onboardingCompleted;
  const setupChip = settingUp ? <Chip tone="blue">{t.badgeInitialSetup}</Chip> : null;

  const policy =
    capabilities.roleManagementMode === 'platform_managed'
      ? { tag: t.accessPolicyPlatformTag, detail: t.accessPolicyPlatformDesc }
      : capabilities.unmappedUserPolicy === 'deny'
        ? { tag: t.accessPolicyStrictTag, detail: t.accessPolicyStrictDesc }
        : { tag: t.accessPolicyJitTag, detail: t.accessPolicyJitDesc };

  const visibleMultiProviders = showAllProviders ? sortedProviders : sortedProviders.slice(0, 3);
  const hiddenProvidersCount = Math.max(0, sortedProviders.length - visibleMultiProviders.length);

  const footerPostureLabel = (() => {
    const providerSummary =
      sortedProviders.length > 1
        ? th
          ? `ผู้ให้บริการ ${sortedProviders.length} ราย`
          : `${sortedProviders.length} providers`
        : sortedProviders.length === 1
          ? sortedProviders[0].name
          : formatIdpProviderLabel(capabilities.activeIdpProvider);
    if (methods.authPosture === 'iap_enforced') {
      return 'Google Cloud IAP';
    }
    if (methods.authPosture === 'idp_only') {
      return th ? `SSO องค์กรเท่านั้น · ${providerSummary}` : `Corporate SSO only · ${providerSummary}`;
    }
    if (methods.authPosture === 'hybrid') {
      return th ? `ไฮบริด · ${providerSummary}` : `Hybrid · ${providerSummary}`;
    }
    return th ? 'บัญชีแพลตฟอร์ม' : formatAuthModeLabel(capabilities.authMode);
  })();

  return (
    <AuthShell
      testId="auth-gate-page"
      locale={locale}
      onLocaleChange={setLocale}
      footer={
        <>
          <span>{t.footerSecurity}</span>
          <span>{footerPostureLabel}</span>
        </>
      }
    >
      {isDeviceFlow ? (
        <Callout
          tone="info"
          testId="auth-device-context-banner"
          title={
            <span className="inline-flex items-center gap-1.5">
              <Laptop className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {th ? 'เข้าสู่ระบบเพื่อยืนยันการเชื่อมต่ออุปกรณ์' : 'Sign in to authorize your device'}
            </span>
          }
        >
          <p className="text-mid">
            {th
              ? 'หลังเข้าสู่ระบบ ระบบจะพากลับไปยังหน้ากรอกรหัส 8 ตัวอักษรที่แสดงในเทอร์มินัลหรือ IDE ของคุณ'
              : 'After signing in, you will confirm the 8-character code shown in your terminal or editor.'}
          </p>
        </Callout>
      ) : null}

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

      {/* Scenario 5: Audited Break-Glass Emergency Org-Admin Recovery */}
      {breakGlassActive ? (
        <AuthCard
          testId="auth-state-breakglass"
          icon={ShieldAlert}
          tone="warn"
          title={t.breakGlassTitle}
          detail={t.breakGlassDesc}
          chip={<Chip tone="warn">{th ? 'บันทึกตรวจสอบระดับสูง' : 'Audited recovery'}</Chip>}
        >
          <Callout
            tone="warn"
            testId="break-glass-audit-warning"
            title={th ? 'ระบบจะบันทึกการเข้าสู่ระบบฉุกเฉินนี้ในบันทึกตรวจสอบความปลอดภัย' : 'High-severity security audit active'}
          >
            <p className="text-mid">
              {th
                ? 'ใช้ได้เฉพาะผู้ดูแลระบบองค์กรที่เปิดใช้งานอยู่ (และต้องยืนยัน 2FA หากเปิดไว้) ทุกการเข้าสู่ระบบจะถูกบันทึกในบันทึกตรวจสอบความปลอดภัย'
                : 'Restricted to active organization administrators (with two-step verification if enrolled). Every recovery login generates a high-severity security audit event.'}
            </p>
          </Callout>
          <LoginForm
            copy={copy}
            locale={locale}
            onAuthenticated={onAuthenticated}
            emergency
            primary
          />
          <div className="border-t border-line pt-3 text-center">
            <button
              type="button"
              data-testid="btn-exit-breakglass"
              onClick={closeBreakGlass}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink"
            >
              <ArrowLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {th ? 'กลับไปหน้าเข้าสู่ระบบปกติ' : 'Back to standard sign-in'}
            </button>
          </div>
        </AuthCard>
      ) : null}

      {/* Scenario 4 (Auto-redirect): Single-IdP IdP-Only with autoRedirectSso */}
      {!breakGlassActive && singleAutoProvider && autoRedirectHref ? (
        <AuthCard
          testId="auth-auto-redirect-card"
          icon={ShieldCheck}
          title={
            th
              ? `กำลังพาคุณไปยัง ${singleAutoProvider.name}…`
              : `Redirecting to ${singleAutoProvider.name}…`
          }
          detail={
            th
              ? 'หน่วยงานของคุณใช้การเข้าสู่ระบบอัตโนมัติผ่านผู้ให้บริการยืนยันตัวตน'
              : 'Your organization uses single sign-on (SSO). You are being routed to your identity provider.'
          }
          chip={setupChip}
        >
          <div className="flex items-center gap-3 rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid">
            <Loader2 className="size-4 shrink-0 animate-spin text-plot" strokeWidth={1.75} aria-hidden="true" />
            <span>
              {th
                ? `กำลังเชื่อมต่อ ${singleAutoProvider.name}…`
                : `Connecting to ${singleAutoProvider.name}…`}
            </span>
          </div>
          <div className="space-y-2.5">
            <a
              href={autoRedirectHref}
              id="btn-oidc-sso-login"
              data-testid="btn-auto-redirect-now"
              className="ledger-btn-primary min-h-10 w-full"
            >
              {t.ssoButtonPrefix} {singleAutoProvider.name}
            </a>
            <button
              type="button"
              data-testid="btn-cancel-auto-redirect"
              onClick={cancelAutoRedirect}
              className="ledger-btn-secondary min-h-10 w-full"
            >
              {th ? 'ยกเลิกและอยู่ที่หน้าเข้าสู่ระบบ' : 'Cancel and stay on sign-in page'}
            </button>
          </div>
        </AuthCard>
      ) : null}

      {/* Scenario 3 & 4 (IdP-Only, 1 IdP or Multi-IdP) */}
      {!breakGlassActive && ssoOnly && !singleAutoProvider ? (
        <AuthCard
          testId="auth-state-sso"
          icon={ShieldCheck}
          title={t.ssoTitle}
          detail={t.ssoSubtitle}
          chip={setupChip}
        >
          {sortedProviders.length === 0 && !methods.iapProtected ? (
            <Callout tone="warn" alert>
              {t.ssoNotReadyNotice}
            </Callout>
          ) : null}

          {isMultiIdp ? (
            <>
              {showHrdForm ? (
                <>
                  <HrdEmailForm
                    locale={locale}
                    onDiscovered={handleHrdDiscovered}
                    redirectingProvider={hrdRedirecting}
                  />
                  {hrdChooseEmail ? (
                    <Callout tone="info" testId="auth-hrd-choose-hint">
                      {th
                        ? `เลือกผู้ให้บริการยืนยันตัวตนขององค์กรสำหรับ ${hrdChooseEmail}`
                        : `Choose your organization’s sign-in provider for ${hrdChooseEmail}.`}
                    </Callout>
                  ) : null}
                  <div className="flex items-center gap-3 text-caption text-muted" role="separator">
                    <span className="flex-1 border-t border-line" />
                    {th ? 'หรือเลือกผู้ให้บริการโดยตรง' : 'or choose a sign-in provider'}
                    <span className="flex-1 border-t border-line" />
                  </div>
                </>
              ) : null}
              <SsoButtons
                capabilities={capabilities}
                copy={copy}
                providers={visibleMultiProviders}
                returnTo={returnTo}
                loginHint={hrdChooseEmail}
                emphasizePrimary={!showHrdForm}
              />
              {hiddenProvidersCount > 0 ? (
                <button
                  type="button"
                  data-testid="btn-show-all-providers"
                  onClick={() => setShowAllProviders(true)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-small font-medium text-plot transition-colors hover:bg-well"
                >
                  <ChevronDown className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  {th
                    ? `แสดงผู้ให้บริการทั้งหมด (+${hiddenProvidersCount})`
                    : `Show all providers (+${hiddenProvidersCount})`}
                </button>
              ) : null}
            </>
          ) : (
            <SsoButtons
              capabilities={capabilities}
              copy={copy}
              providers={sortedProviders}
              returnTo={returnTo}
            />
          )}

          <div className="flex items-center justify-between gap-2 border-t border-line pt-4 text-small">
            <span className="text-mid">{t.accessPolicyLabel}</span>
            <span className="flex min-w-0 items-center gap-1">
              <Chip>{policy.tag}</Chip>
              <InfoButton label={t.accessPolicyLabel} text={policy.detail} />
            </span>
          </div>

          {methods.breakGlassAvailable ? (
            <div className="border-t border-line pt-3 text-center">
              <button
                type="button"
                data-testid="btn-open-breakglass"
                onClick={openBreakGlass}
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink"
              >
                <LifeBuoy className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                {th ? 'เข้าสู่ระบบฉุกเฉินสำหรับผู้ดูแลระบบ' : 'Emergency admin recovery'}
              </button>
            </div>
          ) : null}
        </AuthCard>
      ) : null}

      {/* Scenario 2 (Hybrid, 1 IdP) & Scenario 3 (Hybrid, Multi-IdP) */}
      {!breakGlassActive && hybrid ? (
        <AuthCard
          testId="auth-state-hybrid"
          icon={ShieldCheck}
          title={t.ssoTitle}
          detail={settingUp ? t.hybridSetupSubtitle : t.ssoSubtitle}
          chip={setupChip}
        >
          {isMultiIdp ? (
            hrdLocalEmail !== null ? (
              <LoginForm
                copy={copy}
                locale={locale}
                onAuthenticated={onAuthenticated}
                initialEmail={hrdLocalEmail}
                primary
                onBack={() => {
                  setHrdLocalEmail(null);
                  setShowLocalUnderMulti(false);
                }}
              />
            ) : (
              <>
                {showHrdForm ? (
                  <>
                    <HrdEmailForm
                      locale={locale}
                      onDiscovered={handleHrdDiscovered}
                      redirectingProvider={hrdRedirecting}
                    />
                    {hrdChooseEmail ? (
                      <Callout tone="info" testId="auth-hrd-choose-hint">
                        {th
                          ? `เลือกผู้ให้บริการยืนยันตัวตนสำหรับ ${hrdChooseEmail} หรือใช้รหัสผ่านแพลตฟอร์มด้านล่าง`
                          : `Choose a sign-in provider for ${hrdChooseEmail}, or sign in with platform credentials below.`}
                      </Callout>
                    ) : null}
                    <div className="flex items-center gap-3 text-caption text-muted" role="separator">
                      <span className="flex-1 border-t border-line" />
                      {th ? 'หรือเลือกผู้ให้บริการโดยตรง' : 'or choose a sign-in provider'}
                      <span className="flex-1 border-t border-line" />
                    </div>
                  </>
                ) : null}
                <SsoButtons
                  capabilities={capabilities}
                  copy={copy}
                  providers={visibleMultiProviders}
                  returnTo={returnTo}
                  loginHint={hrdChooseEmail}
                  emphasizePrimary={!showHrdForm}
                />
                {hiddenProvidersCount > 0 ? (
                  <button
                    type="button"
                    data-testid="btn-show-all-providers"
                    onClick={() => setShowAllProviders(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-small font-medium text-plot transition-colors hover:bg-well"
                  >
                    <ChevronDown className="size-4" strokeWidth={1.75} aria-hidden="true" />
                    {th
                      ? `แสดงผู้ให้บริการทั้งหมด (+${hiddenProvidersCount})`
                      : `Show all providers (+${hiddenProvidersCount})`}
                  </button>
                ) : null}
                <div className="border-t border-line pt-3">
                  <button
                    type="button"
                    data-testid="btn-toggle-local-login"
                    aria-expanded={showLocalUnderMulti}
                    onClick={() => setShowLocalUnderMulti((v) => !v)}
                    className="-mx-2 flex min-h-10 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 text-small font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                  >
                    <KeyRound className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                    <span>
                      {th ? 'เข้าสู่ระบบด้วยบัญชีแพลตฟอร์ม' : 'Sign in with platform credentials'}
                    </span>
                    <ChevronDown
                      className={cn(
                        'ml-auto size-4 transition-transform duration-200',
                        showLocalUnderMulti && 'rotate-180',
                      )}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  </button>
                  {showLocalUnderMulti ? (
                    <div className="pt-3">
                      <LoginForm
                        copy={copy}
                        locale={locale}
                        onAuthenticated={onAuthenticated}
                        initialEmail={hrdChooseEmail ?? ''}
                      />
                    </div>
                  ) : null}
                </div>
              </>
            )
          ) : (
            <>
              <SsoButtons
                capabilities={capabilities}
                copy={copy}
                providers={sortedProviders}
                returnTo={returnTo}
              />
              <div className="flex items-center gap-3 text-caption text-muted" role="separator">
                <span className="flex-1 border-t border-line" />
                {t.orLocalAccount}
                <span className="flex-1 border-t border-line" />
              </div>
              <LoginForm copy={copy} locale={locale} onAuthenticated={onAuthenticated} />
            </>
          )}
        </AuthCard>
      ) : null}

      {/* Scenario 1: Platform Auth Only (Day-0 default) */}
      {!breakGlassActive && platformOnly ? (
        <AuthCard
          testId="auth-state-local"
          icon={registering ? UserPlus : KeyRound}
          title={title}
          detail={
            registering
              ? t.registerSubtitle
              : settingUp
                ? t.localSetupSubtitle
                : t.localSignInSubtitle
          }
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
              <RegisterForm copy={copy} locale={locale} capabilities={capabilities} onAuthenticated={onAuthenticated} />
              <p className="border-t border-line pt-4 text-center text-small text-muted">
                {t.alreadyHaveAccount}{' '}
                <button type="button" onClick={() => setTab('login')} className={linkClass}>
                  {t.signInInsteadLink}
                </button>
              </p>
            </>
          ) : (
            <LoginForm copy={copy} locale={locale} onAuthenticated={onAuthenticated} primary>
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
