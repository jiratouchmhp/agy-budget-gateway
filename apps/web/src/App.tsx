import React, { useCallback, useEffect, useState } from 'react';
import type {
  AuthSessionResponse,
  BudgetStatus,
  OpsCapabilities,
  PortalWhoAmIResponse,
  ScopeType,
} from '@agy/shared';
import { Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  getCapabilities,
  getHealth,
  getOnboardingStatus,
  getPortalWhoAmI,
  getTopUps,
  logoutUser,
  resetOnboarding,
  type HealthResponse,
} from './api/client';
import { CommandSearchModal } from './components/CommandSearchModal';
import { ErrorBanner, LoadingLedger } from './components/PageState';
import { StatusTag } from './components/StatusTag';
import { ToastProvider } from './components/ToastProvider';
import { Sidebar, type AppMode, type PrimarySection } from './components/Sidebar';
import { AccessWorkspace, type AccessTab } from './pages/AccessWorkspace';
import { AuthGatePage } from './pages/AuthGatePage';
import { BudgetsWorkspace, type BudgetsTab } from './pages/BudgetsWorkspace';
import { DeveloperPortalPage } from './pages/DeveloperPortalPage';
import { GatewayWorkspace, type GatewayTab } from './pages/GatewayWorkspace';
import { OnboardingWizardPage } from './pages/OnboardingWizardPage';
import { OverviewPage } from './pages/OverviewPage';
import {
  TokenAnalyticsPage,
  type AnalyticsInitialScope,
} from './pages/TokenAnalyticsPage';
import { formatIdpProviderLabel } from './utils/format';

const SECTION_TITLES: Record<PrimarySection, string> = {
  overview: 'Overview',
  usage: 'Usage',
  budgets: 'Budgets',
  gateway: 'Gateway',
  access: 'Access',
};

function readInitialRoute(): {
  mode: AppMode;
  section: PrimarySection;
  budgetsTab: BudgetsTab;
  gatewayTab: GatewayTab;
  accessTab: AccessTab;
} {
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get('mode')?.toLowerCase();
  const rawTab = (
    params.get('tab') ||
    params.get('view') ||
    window.location.hash.replace(/^#\/?/, '')
  ).toLowerCase();

  const mode: AppMode = modeParam === 'portal' || rawTab === 'portal' ? 'portal' : 'admin';

  // Support both new 5-tab URLs and legacy 9-tab bookmarks seamlessly
  if (rawTab === 'usage' || rawTab === 'analytics') {
    return { mode, section: 'usage', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'budgets' || rawTab === 'hierarchy') {
    return { mode, section: 'budgets', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'people') {
    return { mode, section: 'budgets', budgetsTab: 'people', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'topups' || rawTab === 'approvals') {
    return { mode, section: 'budgets', budgetsTab: 'approvals', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'gateway' || rawTab === 'models') {
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'simulator' || rawTab === 'console') {
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: 'console', accessTab: 'identity' };
  }
  if (rawTab === 'ops') {
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: 'ops', accessTab: 'identity' };
  }
  if (rawTab === 'access' || rawTab === 'identity') {
    return { mode, section: 'access', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity' };
  }
  if (rawTab === 'audit') {
    return { mode, section: 'access', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'audit' };
  }
  return { mode, section: 'overview', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity' };
}

class WorkspaceErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message || 'Unexpected rendering error' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="ledger-surface m-6 border-status-blocked-border bg-status-blocked-bg/50 p-6">
          <h2 className="text-sm font-semibold text-status-blocked">Workspace recovery notice</h2>
          <p className="mt-1 text-xs text-mid">{this.state.message}</p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, message: '' })}
            className="ledger-btn-secondary mt-4"
          >
            Reload workspace
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  const initial = readInitialRoute();
  const [mode, setMode] = useState<AppMode>(initial.mode);
  const [activeSection, setActiveSection] = useState<PrimarySection>(initial.section);
  const [budgetsTab, setBudgetsTab] = useState<BudgetsTab>(initial.budgetsTab);
  const [budgetsStatusFilter, setBudgetsStatusFilter] = useState<'all' | BudgetStatus>('all');
  const [gatewayTab, setGatewayTab] = useState<GatewayTab>(initial.gatewayTab);
  const [accessTab, setAccessTab] = useState<AccessTab>(initial.accessTab);
  const [auditInitialPlane, setAuditInitialPlane] = useState<'finops' | 'soc' | 'alerts'>('finops');
  const [analyticsScope, setAnalyticsScope] = useState<AnalyticsInitialScope | null>(null);

  const [pendingTopupsCount, setPendingTopupsCount] = useState(0);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);

  // Runtime Capabilities, Session & Onboarding State
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<OpsCapabilities | null>(null);
  const [whoAmI, setWhoAmI] = useState<PortalWhoAmIResponse | null>(null);
  const [onboardingCompleted, setOnboardingCompleted] = useState(true);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [wizardForcedOpen, setWizardForcedOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const loadBootContext = useCallback(async (showSpinner = false) => {
    if (showSpinner) setBooting(true);
    setBootError(null);
    try {
      const [caps, who, h] = await Promise.all([
        getCapabilities(),
        getPortalWhoAmI(),
        getHealth().catch(() => null),
      ]);
      setCapabilities(caps);
      setWhoAmI(who);
      if (h) setHealth(h);

      let resolvedOnboardingCompleted = who.onboardingCompleted ?? caps.onboardingCompleted;

      if (who.authenticated && who.user?.role === 'org_admin') {
        const status = await getOnboardingStatus().catch(() => null);
        if (status) {
          resolvedOnboardingCompleted = status.completed;
        }
      }
      setOnboardingCompleted(resolvedOnboardingCompleted);

      if (
        who.authenticated &&
        (who.user?.role === 'developer' || (who.authSource === 'iap' && !who.user))
      ) {
        setMode('portal');
      }
    } catch (err) {
      setBootError(
        err instanceof Error ? err.message : 'Unable to connect to Antigravity Control Plane API',
      );
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void loadBootContext(true);
  }, [loadBootContext]);

  // Global ⌘K / Ctrl+K quick search shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const userRole = whoAmI?.user?.role ?? null;
  const userTeamId = whoAmI?.user?.teamId ?? null;
  const isAuthenticated = whoAmI?.authenticated ?? false;
  const isUnenrolledIap = Boolean(isAuthenticated && whoAmI?.authSource === 'iap' && !whoAmI?.user);
  const isIapAccessPending = Boolean(
    isUnenrolledIap && (capabilities?.unmappedUserPolicy === 'deny' || !whoAmI?.canSelfEnroll),
  );
  const isDeveloperLocked = userRole === 'developer' || isUnenrolledIap;
  const isOrgAdmin = userRole === 'org_admin';
  const isAdminRole = !isAuthenticated || userRole === 'org_admin' || userRole === 'bu_admin';
  const canAccessOpsConsole = !isDeveloperLocked;
  const isLiveGateway = capabilities?.liveGatewayConnected === true;
  const showSimulator =
    (isLiveGateway || capabilities?.enableGatewaySimulator !== false) &&
    (!isAuthenticated || userRole !== 'finops_viewer');
  const canViewIdentity = isAdminRole;
  const canViewOps = isAdminRole;

  const isAuthGateMode =
    capabilities?.authMode === 'oidc_sso' ||
    capabilities?.authMode === 'local_pilot' ||
    capabilities?.authMode === 'self_serve';
  const requiresAuthGate = isAuthGateMode && !isAuthenticated;
  const requiresGcpIapAuth = capabilities?.authMode === 'gcp_identity' && !isAuthenticated;
  const showOnboardingWizard =
    !requiresAuthGate &&
    !requiresGcpIapAuth &&
    !isIapAccessPending &&
    (wizardForcedOpen || (isOrgAdmin && !onboardingCompleted && !onboardingDismissed));

  const effectiveMode: AppMode = canAccessOpsConsole ? mode : 'portal';

  useEffect(() => {
    if (
      booting ||
      requiresAuthGate ||
      requiresGcpIapAuth ||
      isIapAccessPending ||
      showOnboardingWizard ||
      !canAccessOpsConsole
    ) {
      return;
    }
    let active = true;
    getTopUps({ status: 'pending' })
      .then((pending) => {
        if (active) setPendingTopupsCount(pending.length);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    booting,
    requiresAuthGate,
    requiresGcpIapAuth,
    isIapAccessPending,
    showOnboardingWizard,
    canAccessOpsConsole,
    effectiveMode,
    activeSection,
  ]);

  // Synchronize browser title & clean URL params
  useEffect(() => {
    if (
      booting ||
      requiresAuthGate ||
      requiresGcpIapAuth ||
      isIapAccessPending ||
      showOnboardingWizard
    ) {
      return;
    }
    document.title =
      effectiveMode === 'portal'
        ? 'My Workspace — Antigravity FinOps'
        : `${SECTION_TITLES[activeSection]} — Antigravity FinOps`;

    const url = new URL(window.location.href);
    url.searchParams.delete('auth_error');
    url.searchParams.delete('email');
    url.searchParams.set('mode', effectiveMode);
    url.searchParams.set('tab', effectiveMode === 'admin' ? activeSection : 'portal');
    url.searchParams.delete('view');
    window.history.replaceState({}, '', url.toString());
  }, [
    booting,
    requiresAuthGate,
    requiresGcpIapAuth,
    isIapAccessPending,
    showOnboardingWizard,
    effectiveMode,
    activeSection,
  ]);

  async function handleAuthenticated(session: AuthSessionResponse) {
    setOnboardingDismissed(false);
    setWizardForcedOpen(false);
    setOnboardingCompleted(session.onboardingCompleted);

    if (session.user.role === 'developer') {
      setMode('portal');
    } else {
      setMode('admin');
      setActiveSection('overview');
    }
    await loadBootContext(false);
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logoutUser();
    } finally {
      setSigningOut(false);
      setWizardForcedOpen(false);
      setOnboardingDismissed(false);
      setPendingTopupsCount(0);
      await loadBootContext(false);
    }
  }

  async function handleOnboardingCompleted() {
    setOnboardingCompleted(true);
    setOnboardingDismissed(false);
    setWizardForcedOpen(false);
    setMode('admin');
    setActiveSection('overview');
    await loadBootContext(false);
  }

  function handleOnboardingSkip() {
    setOnboardingDismissed(true);
    setWizardForcedOpen(false);
    setMode('admin');
    setActiveSection('overview');
  }

  function handleOpenOnboarding() {
    setOnboardingDismissed(false);
    setWizardForcedOpen(true);
  }

  async function handleResetOnboarding() {
    await resetOnboarding();
    setOnboardingCompleted(false);
    setOnboardingDismissed(false);
    setWizardForcedOpen(true);
    await loadBootContext(false);
  }

  function handleSelectSection(section: PrimarySection) {
    if (section !== 'budgets') setBudgetsStatusFilter('all');
    if (section !== 'usage') setAnalyticsScope(null);
    setMode('admin');
    setActiveSection(section);
  }

  function handleInspectScopeUsage(scopeType: ScopeType, scopeId: string) {
    setAnalyticsScope({ scopeType, scopeId });
    setMode('admin');
    setActiveSection('usage');
  }

  function handleOverviewNavigate(
    section: 'usage' | 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: BudgetsTab;
      gatewayTab?: GatewayTab;
      accessTab?: AccessTab;
      auditPlane?: 'finops' | 'soc' | 'alerts';
      scopeType?: ScopeType;
      scopeId?: string;
    },
  ) {
    if (opts?.budgetsTab) setBudgetsTab(opts.budgetsTab);
    if (opts?.gatewayTab) setGatewayTab(opts.gatewayTab);
    if (opts?.accessTab) setAccessTab(opts.accessTab);
    if (opts?.auditPlane) setAuditInitialPlane(opts.auditPlane);
    if (opts?.scopeType && opts?.scopeId) {
      setAnalyticsScope({ scopeType: opts.scopeType, scopeId: opts.scopeId });
    }
    setMode('admin');
    setActiveSection(section);
  }

  return (
    <ToastProvider>
      {booting ? (
        <div
          data-testid="app-booting"
          className="mx-auto flex min-h-screen max-w-[1360px] flex-col justify-center bg-card px-6 py-10"
        >
          <LoadingLedger rows={4} />
        </div>
      ) : bootError && !capabilities ? (
        <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center bg-card px-6 py-10">
          <ErrorBanner message={bootError} onRetry={() => void loadBootContext(true)} />
        </div>
      ) : requiresAuthGate && capabilities ? (
        <AuthGatePage capabilities={capabilities} onAuthenticated={handleAuthenticated} />
      ) : requiresGcpIapAuth ? (
        <div
          data-testid="gcp-identity-required"
          className="flex min-h-screen items-center justify-center bg-paper px-5 py-10"
        >
          <div className="ledger-surface max-w-md space-y-4 p-6 text-center">
            <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-accent-border bg-accent-subtle text-plot">
              <Lock className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <div>
              <h1 className="text-base font-semibold text-ink">
                Google Cloud Identity Sign-In Required
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-mid">
                This deployment enforces{' '}
                <code className="font-mono-tabular">AUTH_MODE=gcp_identity</code>. Open this portal
                through Cloud Run IAP or supply a verified OIDC Bearer token.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadBootContext(true)}
              className="ledger-btn-primary w-full justify-center"
            >
              <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
              Retry session check
            </button>
          </div>
        </div>
      ) : isIapAccessPending ? (
        <div
          data-testid="iap-access-pending"
          className="flex min-h-screen items-center justify-center bg-paper px-5 py-10"
        >
          <div className="ledger-surface w-full max-w-[480px] overflow-hidden">
            <div className="border-b border-line bg-paper px-6 py-4">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-status-alert uppercase">
                  <ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Group Authorization Required
                </span>
                <StatusTag
                  label={formatIdpProviderLabel(
                    capabilities?.activeIdpProvider ?? 'gcp_cloud_identity',
                  )}
                  tone="cobalt"
                />
              </div>
              <h1 className="mt-2 text-[18px] font-semibold tracking-tight text-ink">
                Access pending — IdP group membership required
              </h1>
            </div>

            <div className="space-y-4 p-6">
              <div className="rounded-lg border border-line bg-paper px-3.5 py-2.5">
                <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                  Verified Corporate Email
                </span>
                <code
                  data-testid="iap-pending-email"
                  className="mt-0.5 block font-mono-tabular text-[13px] font-semibold text-ink"
                >
                  {whoAmI?.email ?? 'Unknown identity'}
                </code>
              </div>

              <p className="text-xs leading-relaxed text-mid">
                Your identity was verified by Google Cloud IAP, but access is controlled by
                enterprise IdP group mappings. Ask your administrator to add your corporate account
                to an authorized group under <strong className="font-semibold text-ink">Access</strong>.
              </p>

              <button
                type="button"
                id="btn-recheck-access"
                data-testid="btn-recheck-access"
                onClick={() => void loadBootContext(true)}
                className="ledger-btn-primary w-full justify-center py-2.5 text-[13px] font-semibold"
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                Re-check access
              </button>
            </div>
          </div>
        </div>
      ) : showOnboardingWizard ? (
        <OnboardingWizardPage
          adminEmail={whoAmI?.user?.email ?? whoAmI?.email}
          onSkip={handleOnboardingSkip}
          onCompleted={handleOnboardingCompleted}
        />
      ) : (
        <div className="flex min-h-screen flex-col bg-paper/45 text-ink md:flex-row">
          <Sidebar
            mode={effectiveMode}
            activeSection={activeSection}
            pendingTopupsCount={pendingTopupsCount}
            health={health}
            capabilities={capabilities}
            whoAmI={whoAmI}
            onboardingCompleted={onboardingCompleted}
            canAccessOpsConsole={canAccessOpsConsole}
            signingOut={signingOut}
            onSelectSection={handleSelectSection}
            onSwitchMode={(nextMode) => {
              if (nextMode === 'admin' && !canAccessOpsConsole) return;
              setMode(nextMode);
            }}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenOnboarding={handleOpenOnboarding}
            onSignOut={() => void handleSignOut()}
          />

          <div className="flex min-w-0 flex-1 flex-col">
            <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 sm:px-8">
              <WorkspaceErrorBoundary>
                {effectiveMode === 'portal' ? (
                  <DeveloperPortalPage
                    capabilities={capabilities}
                    initialWhoAmI={whoAmI}
                    onEnrolled={() => loadBootContext(false)}
                  />
                ) : activeSection === 'overview' ? (
                  <OverviewPage
                    capabilities={capabilities}
                    approverEmail={whoAmI?.user?.email}
                    userRole={userRole}
                    userTeamId={userTeamId}
                    isOrgAdmin={isOrgAdmin}
                    onboardingCompleted={onboardingCompleted}
                    onNavigate={handleOverviewNavigate}
                    onOpenPortal={() => setMode('portal')}
                    onOpenOnboarding={handleOpenOnboarding}
                    onPendingTopupsChange={setPendingTopupsCount}
                  />
                ) : activeSection === 'usage' ? (
                  <TokenAnalyticsPage
                    capabilities={capabilities}
                    userRole={userRole}
                    userTeamId={userTeamId}
                    initialScope={analyticsScope}
                  />
                ) : activeSection === 'budgets' ? (
                  <BudgetsWorkspace
                    initialTab={budgetsTab}
                    initialStatusFilter={budgetsStatusFilter}
                    userRole={userRole}
                    userTeamId={userTeamId}
                    operatorEmail={whoAmI?.user?.email}
                    pendingTopupsCount={pendingTopupsCount}
                    onPendingCountChange={setPendingTopupsCount}
                    onInspectUsage={handleInspectScopeUsage}
                  />
                ) : activeSection === 'gateway' ? (
                  <GatewayWorkspace
                    initialTab={gatewayTab}
                    capabilities={capabilities}
                    userRole={userRole}
                    isOrgAdmin={isOrgAdmin}
                    onboardingCompleted={onboardingCompleted}
                    operatorEmail={whoAmI?.user?.email}
                    canViewOps={canViewOps}
                    canUseConsole={showSimulator}
                    onJumpToApprovals={() => {
                      setBudgetsTab('approvals');
                      setActiveSection('budgets');
                    }}
                    onOpenOnboarding={handleOpenOnboarding}
                    onResetOnboarding={handleResetOnboarding}
                    onRefreshCapabilities={() => void loadBootContext(false)}
                  />
                ) : (
                  <AccessWorkspace
                    initialTab={accessTab}
                    initialAuditPlane={auditInitialPlane}
                    capabilities={capabilities}
                    userRole={userRole}
                    canViewIdentity={canViewIdentity}
                    onOpenPeople={() => {
                      setBudgetsTab('people');
                      setActiveSection('budgets');
                    }}
                  />
                )}
              </WorkspaceErrorBoundary>
            </main>
          </div>

          <CommandSearchModal
            open={searchOpen}
            onClose={() => setSearchOpen(false)}
            onSelectScope={handleInspectScopeUsage}
            onJumpSection={handleSelectSection}
          />
        </div>
      )}
    </ToastProvider>
  );
}

export default App;
