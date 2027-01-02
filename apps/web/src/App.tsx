import { MotionConfig } from 'framer-motion';
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatPageTitle,
  getRoleCapabilities,
  type AuthSessionResponse,
  type HierarchyTreeResponse,
  type InboxCounts,
  type OpsCapabilities,
  type PortalWhoAmIResponse,
  type PublicLoginMethodsResponse,
  type UserRole,
} from '@agy/shared';
import {
  clearHierarchyRequestCache,
  getAuthMethods,
  getCapabilities,
  getHealth,
  getHierarchy,
  getOnboardingStatus,
  getPortalWhoAmI,
  logoutUser,
  onIapSessionExpired,
  onUnauthorizedSession,
  resetOnboarding,
  type HealthResponse,
} from './api/client';
import { getInbox } from './api/inbox';
import { AccessPendingScreen, IapSignInRequiredScreen, SessionExpiredDialog } from './components/AccessScreens';
import { CommandSearchModal } from './components/CommandSearchModal';
import { ErrorBanner, LoadingLedger, PageErrorBoundary } from './components/PageState';
import { MobileTopBar, Sidebar } from './components/Sidebar';
import { ThemeProvider } from './components/ThemeProvider';
import { ToastProvider, useToast } from './components/ToastProvider';
import { assignUnitColors } from './components/ui/colors';
import { PageBarSlot } from './components/ui/PageBar';
import {
  clearDeviceApproval,
  readDeviceApproval,
  type DeviceApprovalRequest,
} from './deviceApproval';
import {
  LOCALE_CHANGE_EVENT,
  LOCALE_STORAGE_KEY,
  readStoredLocale,
  type PortalLocale,
} from './i18n/portalCopy';
import { RouterProvider, useRouter } from './router';
import {
  PAGES,
  activeView,
  isDeviceApprovalPath,
  isLoginPath,
  resolveAllowedRoute,
  sameRoute,
  startRoute,
  type AccessContext,
  type Route,
} from './routes';
import {
  DisplayCurrencyProvider,
  SessionContext,
  createCoalescedLoader,
  shouldResetSessionDerivedState,
  type Session,
  type SessionIdentity,
} from './session';
import { cn } from './utils/cn';
import { setActiveDisplayCurrency, setActiveDisplayTimeZone } from './utils/format';

let homePageModulePromise: Promise<{ default: typeof import('./pages/HomePage').HomePage }> | null =
  null;

export function preloadHomePage() {
  if (!homePageModulePromise) {
    homePageModulePromise = import('./pages/HomePage')
      .then((m) => ({ default: m.HomePage }))
      .catch((err) => {
        homePageModulePromise = null;
        throw err;
      });
  }
  return homePageModulePromise;
}

const HomePage = lazy(preloadHomePage);
const InboxPage = lazy(() => import('./pages/InboxPage').then((m) => ({ default: m.InboxPage })));
const CostsPage = lazy(() => import('./pages/CostsPage').then((m) => ({ default: m.CostsPage })));
const SavingsPage = lazy(() => import('./pages/SavingsPage').then((m) => ({ default: m.SavingsPage })));
const AdoptionPage = lazy(() => import('./pages/AdoptionPage').then((m) => ({ default: m.AdoptionPage })));
const ChargebackPage = lazy(() => import('./pages/ChargebackPage').then((m) => ({ default: m.ChargebackPage })));
const BudgetsPage = lazy(() => import('./pages/BudgetsPage').then((m) => ({ default: m.BudgetsPage })));
const OrganizationPage = lazy(() =>
  import('./pages/OrganizationPage').then((m) => ({ default: m.OrganizationPage })),
);
const PeoplePage = lazy(() => import('./pages/PeoplePage').then((m) => ({ default: m.PeoplePage })));
const ModelsPage = lazy(() => import('./pages/ModelsPage').then((m) => ({ default: m.ModelsPage })));
const GuardrailsPage = lazy(() => import('./pages/GuardrailsPage').then((m) => ({ default: m.GuardrailsPage })));
const AccessPage = lazy(() => import('./pages/AccessPage').then((m) => ({ default: m.AccessPage })));
const AuditPage = lazy(() => import('./pages/AuditPage').then((m) => ({ default: m.AuditPage })));
const SystemHealthPage = lazy(() => import('./pages/SystemHealthPage').then((m) => ({ default: m.SystemHealthPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const DeveloperPortalPage = lazy(() =>
  import('./pages/DeveloperPortalPage').then((m) => ({ default: m.DeveloperPortalPage })),
);
const ConnectToolsPage = lazy(() =>
  import('./pages/ConnectToolsPage').then((m) => ({ default: m.ConnectToolsPage })),
);
const OnboardingWizardPage = lazy(() =>
  import('./pages/OnboardingWizardPage').then((m) => ({ default: m.OnboardingWizardPage })),
);
const AuthGatePage = lazy(() =>
  import('./pages/AuthGatePage').then((m) => ({ default: m.AuthGatePage })),
);
const PasswordRotationScreen = lazy(() =>
  import('./components/auth/PasswordRotationScreen').then((m) => ({
    default: m.PasswordRotationScreen,
  })),
);
const DeviceApprovalCard = lazy(() =>
  import('./components/DeviceApprovalCard').then((m) => ({ default: m.DeviceApprovalCard })),
);

function hasBreakGlassQueryFlag(): boolean {
  const val = (new URLSearchParams(window.location.search).get('breakglass') ?? '')
    .trim()
    .toLowerCase();
  return val === '1' || val === 'true';
}

export const INBOX_REFRESH_MS = 300_000;

function PageOutlet({ page }: { page: Route['page'] }) {
  switch (page) {
    case 'home':
      return <HomePage />;
    case 'inbox':
      return <InboxPage />;
    case 'costs':
      return <CostsPage />;
    case 'savings':
      return <SavingsPage />;
    case 'adoption':
      return <AdoptionPage />;
    case 'chargeback':
      return <ChargebackPage />;
    case 'budgets':
      return <BudgetsPage />;
    case 'organization':
      return <OrganizationPage />;
    case 'people':
      return <PeoplePage />;
    case 'models':
      return <ModelsPage />;
    case 'guardrails':
      return <GuardrailsPage />;
    case 'access':
      return <AccessPage />;
    case 'audit':
      return <AuditPage />;
    case 'health':
      return <SystemHealthPage />;
    case 'settings':
      return <SettingsPage />;
    case 'me':
      return <DeveloperPortalPage />;
    case 'connect':
      return <ConnectToolsPage />;
  }
}

interface Boot {
  capabilities: OpsCapabilities;
  whoAmI: PortalWhoAmIResponse;
  health: HealthResponse | null;
  authMethods: PublicLoginMethodsResponse | null;
}

function Console() {
  const { route, navigate } = useRouter();
  const { pushToast } = useToast();
  const [boot, setBoot] = useState<Boot | null>(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [setupFinished, setSetupFinished] = useState(true);
  const [setupOpen, setSetupOpen] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [breakGlassRequested, setBreakGlassRequested] = useState(hasBreakGlassQueryFlag);
  const [device, setDevice] = useState<DeviceApprovalRequest | null>(readDeviceApproval);
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [inboxCounts, setInboxCounts] = useState<InboxCounts | null>(null);
  const [inboxSettled, setInboxSettled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pageBarSlot, setPageBarSlot] = useState<HTMLElement | null>(null);
  const [portalLocale, setPortalLocale] = useState<PortalLocale>(() => readStoredLocale());
  const lastIdentityRef = useRef<SessionIdentity | null>(null);
  const sessionGenRef = useRef(0);
  const treeAbortRef = useRef<AbortController | null>(null);
  const inboxAbortRef = useRef<AbortController | null>(null);
  const redirected = useRef<string | null>(null);

  const invalidateSessionFetches = useCallback(() => {
    sessionGenRef.current += 1;
    treeAbortRef.current?.abort();
    treeAbortRef.current = null;
    inboxAbortRef.current?.abort();
    inboxAbortRef.current = null;
  }, []);

  const abortAndResetSessionData = useCallback(() => {
    invalidateSessionFetches();
    clearHierarchyRequestCache();
    setTree(null);
    setTreeError(null);
    setInboxCounts(null);
    setInboxSettled(false);
    setActiveDisplayTimeZone('UTC');
    redirected.current = null;
  }, [invalidateSessionFetches]);

  const bootLoader = useMemo(() => {
    const loader = createCoalescedLoader<[boolean]>(async (generation, showSpinner) => {
      if (showSpinner) setBooting(true);
      setBootError(null);
      try {
        const [capabilities, whoAmI, health, authMethods] = await Promise.all([
          getCapabilities(),
          getPortalWhoAmI(),
          getHealth().catch(() => null),
          getAuthMethods().catch(() => null),
        ]);
        if (!loader.isCurrent(generation)) return;
        const nextIdentity: SessionIdentity = {
          authenticated: whoAmI.authenticated,
          userId: whoAmI.authenticated ? (whoAmI.user?.userId ?? null) : null,
          email: whoAmI.authenticated ? (whoAmI.user?.email ?? whoAmI.email ?? null) : null,
        };
        if (shouldResetSessionDerivedState(lastIdentityRef.current, nextIdentity)) {
          abortAndResetSessionData();
        }
        lastIdentityRef.current = nextIdentity;
        setActiveDisplayCurrency(capabilities.displayCurrency, capabilities.exchangeRateToUsd);
        let finished = whoAmI.onboardingCompleted ?? capabilities.onboardingCompleted;
        if (
          whoAmI.authenticated &&
          whoAmI.user?.role === 'org_admin' &&
          whoAmI.user.mustChangePassword !== true
        ) {
          finished = (await getOnboardingStatus().catch(() => null))?.completed ?? finished;
          if (!loader.isCurrent(generation)) return;
        }
        setSetupFinished(finished);
        setBoot({ capabilities, whoAmI, health, authMethods });
      } catch (err) {
        if (!loader.isCurrent(generation)) return;
        setBootError(err instanceof Error ? err.message : 'The console could not reach its server.');
      } finally {
        if (loader.isCurrent(generation)) setBooting(false);
      }
    });
    return loader;
  }, [abortAndResetSessionData]);

  const load = useCallback(
    (showSpinner: boolean, options?: { force?: boolean }) =>
      bootLoader.run(showSpinner, options),
    [bootLoader],
  );

  const shouldPreloadHome =
    route?.page === 'home' ||
    (route === null &&
      device === null &&
      (window.location.pathname === '/' || window.location.pathname === '') &&
      !isLoginPath(window.location.pathname) &&
      !isDeviceApprovalPath(window.location.pathname, window.location.search));
  useEffect(() => {
    if (shouldPreloadHome) void preloadHomePage().catch(() => {});
  }, [shouldPreloadHome]);

  useEffect(() => {
    void load(true);
  }, [load]);
  useEffect(
    () =>
      onUnauthorizedSession(() => {
        invalidateSessionFetches();
        void load(false);
      }),
    [invalidateSessionFetches, load],
  );
  useEffect(
    () =>
      onIapSessionExpired(() => {
        invalidateSessionFetches();
        setSessionExpired(true);
      }),
    [invalidateSessionFetches],
  );

  const capabilities = boot?.capabilities ?? null;
  const whoAmI = boot?.whoAmI ?? null;
  const authMethods = boot?.authMethods ?? null;
  const signedIn = whoAmI?.authenticated ?? false;
  const unenrolled = signedIn && whoAmI?.authSource === 'iap' && !whoAmI.user;
  const openDevelopment = !signedIn && capabilities?.authMode === 'dev_open';
  const role: UserRole | null = openDevelopment ? 'org_admin' : (whoAmI?.user?.role ?? null);

  const breakGlassAvailable = Boolean(
    authMethods?.breakGlassAvailable ?? capabilities?.allowBootstrapRecovery,
  );
  const iapBreakGlass =
    !signedIn && capabilities?.authMode === 'gcp_identity' && breakGlassAvailable && breakGlassRequested;
  const needsSignIn =
    !signedIn &&
    (capabilities?.authMode === 'oidc_sso' ||
      capabilities?.authMode === 'local_pilot' ||
      capabilities?.authMode === 'self_serve' ||
      iapBreakGlass);
  const needsIap = !signedIn && capabilities?.authMode === 'gcp_identity' && !iapBreakGlass;
  const accessPending =
    unenrolled && (capabilities?.unmappedUserPolicy === 'deny' || !whoAmI?.canSelfEnroll);
  const mustChangePassword = signedIn && !unenrolled && whoAmI?.user?.mustChangePassword === true;
  const ready =
    Boolean(boot) && !needsSignIn && !needsIap && !accessPending && !mustChangePassword;
  const approvingDevice = ready && signedIn && !unenrolled && device !== null;

  const access = useMemo<AccessContext>(
    () => ({
      role: unenrolled ? 'developer' : role,
      canTestModels:
        capabilities?.liveGatewayConnected === true || capabilities?.enableGatewaySimulator !== false,
      modelGardenMaasOnly: capabilities?.modelGardenMaasOnly !== false,
      allowPhase1StaticKeys: capabilities?.allowPhase1StaticKeys === true,
      activePhase1KeyCount: capabilities?.activePhase1KeyCount ?? 0,
    }),
    [
      unenrolled,
      role,
      capabilities?.liveGatewayConnected,
      capabilities?.enableGatewaySimulator,
      capabilities?.modelGardenMaasOnly,
      capabilities?.allowPhase1StaticKeys,
      capabilities?.activePhase1KeyCount,
    ],
  );
  const can = getRoleCapabilities(access.role);
  const usesConsole = ready && !approvingDevice && can.canViewOrgAndFinops;

  const reloadTree = useCallback(async () => {
    const gen = sessionGenRef.current;
    treeAbortRef.current?.abort();
    const ctrl = new AbortController();
    treeAbortRef.current = ctrl;
    setTreeError(null);
    try {
      const next = await getHierarchy({ includeUsers: false });
      if (ctrl.signal.aborted || gen !== sessionGenRef.current) return;
      assignUnitColors(next);
      setActiveDisplayTimeZone(next.organizations[0]?.policy?.resetTimezone || 'UTC');
      setTree(next);
    } catch (err) {
      if (ctrl.signal.aborted || gen !== sessionGenRef.current) return;
      setTreeError(err instanceof Error ? err.message : 'Units and teams could not be loaded.');
    } finally {
      if (treeAbortRef.current === ctrl) treeAbortRef.current = null;
    }
  }, []);

  const modelGardenMaasOnly = capabilities?.modelGardenMaasOnly !== false;
  const sessionUserId = whoAmI?.user?.userId ?? null;
  const sessionEmail = whoAmI?.user?.email ?? whoAmI?.email ?? null;

  const refreshInbox = useCallback(() => {
    const gen = sessionGenRef.current;
    inboxAbortRef.current?.abort();
    const ctrl = new AbortController();
    inboxAbortRef.current = ctrl;
    getInbox({ pageSize: 1, modelGardenMaasOnly }, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || gen !== sessionGenRef.current) return;
        setInboxCounts(res.counts);
      })
      .catch(() => {
        // The Inbox page reports its own errors. A missing count is not worth a message.
      })
      .finally(() => {
        if (inboxAbortRef.current === ctrl) inboxAbortRef.current = null;
        if (!ctrl.signal.aborted && gen === sessionGenRef.current) {
          setInboxSettled(true);
        }
      });
  }, [modelGardenMaasOnly]);

  useEffect(() => {
    if (!usesConsole) return;
    void reloadTree();
    refreshInbox();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshInbox();
    }, INBOX_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
      treeAbortRef.current?.abort();
      treeAbortRef.current = null;
      inboxAbortRef.current?.abort();
      inboxAbortRef.current = null;
    };
  }, [usesConsole, signedIn, sessionUserId, sessionEmail, reloadTree, refreshInbox]);

  // Choose a start page when the address names none. Only a team manager waits briefly for the
  // Inbox count so they can start in Inbox when work is waiting; every other role redirects at once.
  const waitingForTeamInbox =
    ready && !approvingDevice && !route && access.role === 'team_manager' && !inboxSettled;
  const [startWaitOver, setStartWaitOver] = useState(false);
  useEffect(() => {
    if (!waitingForTeamInbox) {
      setStartWaitOver(false);
      return;
    }
    const timer = window.setTimeout(() => setStartWaitOver(true), 2500);
    return () => window.clearTimeout(timer);
  }, [waitingForTeamInbox]);
  useEffect(() => {
    if (!ready || approvingDevice || route) return;
    if (waitingForTeamInbox && !startWaitOver) return;
    navigate(startRoute(access, inboxCounts?.all ?? 0), { replace: true });
  }, [ready, approvingDevice, route, waitingForTeamInbox, startWaitOver, access, inboxCounts, navigate]);

  // Send people to a page they may open when an address is meant for another role.
  const allowedRoute = ready && route ? resolveAllowedRoute(route, access, inboxCounts?.all ?? 0) : null;
  useEffect(() => {
    if (!route || !allowedRoute || sameRoute(route, allowedRoute)) return;
    if (route.page !== allowedRoute.page && redirected.current !== route.page) {
      redirected.current = route.page;
      pushToast({
        variant: 'info',
        title: `${PAGES[route.page].label} is not part of your role`,
        description: 'You were taken to your start page instead.',
      });
    }
    navigate(allowedRoute, { replace: true });
  }, [route, allowedRoute, navigate, pushToast]);

  useEffect(() => {
    if (mustChangePassword) {
      document.title = formatPageTitle('Update your password');
    } else if (approvingDevice) {
      document.title = formatPageTitle('Approve a device');
    } else if (ready && allowedRoute) {
      const view = PAGES[allowedRoute.page].views.find((v) => v.id === activeView(allowedRoute));
      const label = allowedRoute.view && view ? view.label : PAGES[allowedRoute.page].label;
      document.title = formatPageTitle(label);
    } else {
      document.title = formatPageTitle();
    }
  }, [mustChangePassword, approvingDevice, ready, allowedRoute]);

  const isLocalizedPortal =
    Boolean(ready && !approvingDevice && !setupOpen && allowedRoute) &&
    (allowedRoute!.page === 'me' || allowedRoute!.page === 'connect');

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLocaleChange = (evt: Event) => {
      const detail = (evt as CustomEvent<PortalLocale>).detail;
      if (detail === 'en' || detail === 'th') {
        setPortalLocale(detail);
      }
    };
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === LOCALE_STORAGE_KEY && (evt.newValue === 'en' || evt.newValue === 'th')) {
        setPortalLocale(evt.newValue);
      }
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, onLocaleChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(LOCALE_CHANGE_EVENT, onLocaleChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (ready && !approvingDevice && !setupOpen && allowedRoute) {
      document.documentElement.lang = isLocalizedPortal ? portalLocale : 'en';
    }
  }, [ready, approvingDevice, setupOpen, allowedRoute, isLocalizedPortal, portalLocale]);

  useEffect(() => {
    if (!usesConsole) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [usesConsole]);

  async function handleSignedIn(session: AuthSessionResponse) {
    invalidateSessionFetches();
    setSetupFinished(session.onboardingCompleted);
    setBreakGlassRequested(false);
    setDevice(readDeviceApproval());
    await load(false, { force: true });
  }

  async function handleSignOut() {
    setSigningOut(true);
    invalidateSessionFetches();
    try {
      await logoutUser();
    } finally {
      setSigningOut(false);
      setSetupOpen(false);
      setBreakGlassRequested(false);
      abortAndResetSessionData();
      setMenuOpen(false);
      await load(false, { force: true });
    }
  }

  const canRunSetup = can.canManageIdentityAndSync;
  const session = useMemo<Session | null>(() => {
    if (!boot) return null;
    const resolvedLocalAuthEnabled =
      boot.capabilities.localAuthEnabled ??
      boot.authMethods?.localAuthEnabled ??
      !boot.capabilities.bootstrapAdminRetired;
    return {
      ...boot,
      authMethod: boot.whoAmI.authMethod ?? null,
      localAuthEnabled: resolvedLocalAuthEnabled,
      role: access.role,
      can,
      access,
      userId: boot.whoAmI.user?.userId ?? null,
      email: boot.whoAmI.user?.email ?? boot.whoAmI.email ?? null,
      teamId: boot.whoAmI.user?.teamId ?? null,
      buId: boot.whoAmI.user?.buId ?? null,
      tree,
      treeError,
      reloadTree,
      inboxCounts,
      refreshInbox,
      refresh: () => load(false),
      setupFinished,
      openSetup: canRunSetup ? () => setSetupOpen(true) : null,
      restartSetup: canRunSetup
        ? async () => {
            await resetOnboarding();
            setSetupFinished(false);
            setSetupOpen(true);
            await load(false);
          }
        : null,
    };
  }, [
    boot,
    access,
    can,
    tree,
    treeError,
    reloadTree,
    inboxCounts,
    refreshInbox,
    load,
    setupFinished,
    canRunSetup,
  ]);

  const loading = (
    <div data-testid="app-booting" className="mx-auto flex min-h-screen max-w-[1360px] flex-col justify-center bg-canvas px-6 py-10">
      <LoadingLedger rows={4} />
    </div>
  );

  let screen: React.ReactNode;
  if (booting) {
    screen = loading;
  } else if (!boot || !capabilities || !session) {
    screen = (
      <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center bg-canvas px-6 py-10">
        <ErrorBanner
          message={bootError ?? 'The console could not reach its server.'}
          onRetry={() => void load(true)}
        />
      </div>
    );
  } else if (needsSignIn) {
    screen = (
      <PageErrorBoundary variant="screen" resetKey="auth-gate" title="Sign-in stopped working">
        <Suspense fallback={loading}>
          <AuthGatePage
            capabilities={capabilities}
            authMethods={authMethods}
            onAuthenticated={handleSignedIn}
            onExitBreakGlass={() => setBreakGlassRequested(false)}
          />
        </Suspense>
      </PageErrorBoundary>
    );
  } else if (needsIap) {
    screen = (
      <IapSignInRequiredScreen
        onRetry={() => void load(true)}
        breakGlassAvailable={breakGlassAvailable}
        onOpenBreakGlass={() => {
          setBreakGlassRequested(true);
          const url = new URL(window.location.href);
          url.pathname = '/login';
          url.searchParams.set('breakglass', '1');
          window.history.replaceState({}, '', url.toString());
        }}
      />
    );
  } else if (accessPending) {
    screen = (
      <AccessPendingScreen
        email={whoAmI?.email ?? null}
        provider={capabilities.activeIdpProvider ?? 'gcp_cloud_identity'}
        onRetry={() => void load(true)}
      />
    );
  } else if (mustChangePassword) {
    screen = (
      <PageErrorBoundary variant="screen" resetKey="password-rotation" title="Password update stopped working">
        <Suspense fallback={loading}>
          <PasswordRotationScreen
            email={session.email ?? ''}
            displayName={whoAmI?.user?.displayName ?? null}
            isAdmin={whoAmI?.user?.role === 'org_admin'}
            mfaEnabled={Boolean(whoAmI?.user?.mfaEnabled)}
            onCompleted={() => void load(false, { force: true })}
            onSignOut={() => void handleSignOut()}
          />
        </Suspense>
      </PageErrorBoundary>
    );
  } else if (approvingDevice && device) {
    screen = (
      <PageErrorBoundary variant="screen" resetKey="device-approval" title="Device approval stopped working">
        <Suspense fallback={loading}>
          <DeviceApprovalCard
            initialEnrollmentId={device.enrollmentId}
            initialUserCode={device.userCode}
            userEmail={session.email ?? ''}
            userDisplayName={whoAmI?.user?.displayName ?? null}
            deploymentProfile={capabilities.deploymentProfile ?? 'enterprise'}
            onDone={() => {
              clearDeviceApproval();
              setDevice(null);
              navigate({ page: 'me' }, { replace: true });
            }}
          />
        </Suspense>
      </PageErrorBoundary>
    );
  } else if (setupOpen) {
    screen = (
      <PageErrorBoundary variant="screen" resetKey="onboarding" title="Setup stopped working">
        <Suspense fallback={loading}>
          <OnboardingWizardPage
            adminEmail={session.email ?? undefined}
            onSkip={() => setSetupOpen(false)}
            onCompleted={async () => {
              setSetupFinished(true);
              setSetupOpen(false);
              navigate({ page: 'home' });
              await load(false, { force: true });
            }}
          />
        </Suspense>
      </PageErrorBoundary>
    );
  } else if (!allowedRoute) {
    screen = loading;
  } else {
    const skipLabel =
      isLocalizedPortal && portalLocale === 'th'
        ? 'ข้ามไปยังเนื้อหา'
        : 'Skip to content';
    screen = (
      <div className="min-h-screen bg-canvas text-ink lg:flex">
        <a
          href="#main"
          data-testid="skip-to-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-card focus:px-3 focus:py-2 focus:text-body focus:shadow-[var(--shadow-popover)]"
        >
          {skipLabel}
        </a>
        {usesConsole ? (
          <Sidebar
            mobileOpen={menuOpen}
            onCloseMobile={() => setMenuOpen(false)}
            onOpenSearch={() => setSearchOpen(true)}
            onSignOut={() => void handleSignOut()}
            signingOut={signingOut}
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <MobileTopBar
            hasMenu={usesConsole}
            onOpenMenu={() => setMenuOpen(true)}
            onSignOut={() => void handleSignOut()}
            signingOut={signingOut}
          />
          <main id="main" className="app-main flex min-w-0 flex-1 flex-col">
            {/* `PageBar` puts itself here, so it can reach from edge to edge and stay in view. */}
            <div ref={setPageBarSlot} className={cn('z-20 lg:sticky', usesConsole ? 'lg:top-0' : 'lg:top-14')} />
            <div className="mx-auto w-full max-w-[1360px] flex-1 px-4 pt-[18px] pb-10 sm:px-7 lg:pt-[22px] lg:pb-12">
              <PageBarSlot.Provider value={pageBarSlot}>
                <PageErrorBoundary
                  key={`${allowedRoute.page}/${allowedRoute.view ?? ''}`}
                  resetKey={`${allowedRoute.page}/${allowedRoute.view ?? ''}`}
                >
                  <Suspense fallback={<LoadingLedger rows={4} />}>
                    <PageOutlet page={allowedRoute.page} />
                  </Suspense>
                </PageErrorBoundary>
              </PageBarSlot.Provider>
            </div>
          </main>
        </div>
        {usesConsole ? (
          <CommandSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
        ) : null}
      </div>
    );
  }

  return (
    <DisplayCurrencyProvider
      currency={capabilities?.displayCurrency}
      rate={capabilities?.exchangeRateToUsd}
    >
      <SessionContext.Provider value={session}>
        {screen}
        {sessionExpired ? <SessionExpiredDialog /> : null}
      </SessionContext.Provider>
    </DisplayCurrencyProvider>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <MotionConfig reducedMotion="user">
        <ToastProvider>
          <RouterProvider>
            <PageErrorBoundary variant="app" title="The console stopped working">
              <Console />
            </PageErrorBoundary>
          </RouterProvider>
        </ToastProvider>
      </MotionConfig>
    </ThemeProvider>
  );
}

export default App;
