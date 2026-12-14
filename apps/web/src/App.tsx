import React, { useCallback, useEffect, useState } from 'react';
import type {
  AuthSessionResponse,
  BudgetStatus,
  OpsCapabilities,
  PortalWhoAmIResponse,
  ScopeType,
} from '@agy/shared';
import { AnimatePresence, motion } from 'framer-motion';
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
import { ErrorBanner, LoadingLedger } from './components/PageState';
import { Sidebar, type AppMode, type WorkspaceId } from './components/Sidebar';
import { StatusTag } from './components/StatusTag';
import { ToastProvider } from './components/ToastProvider';
import { formatIdpProviderLabel } from './utils/format';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { AuthGatePage } from './pages/AuthGatePage';
import { DeveloperPortalPage } from './pages/DeveloperPortalPage';
import { HierarchyPage } from './pages/HierarchyPage';
import { IdentityPage } from './pages/IdentityPage';
import { ModelsPage } from './pages/ModelsPage';
import { OnboardingWizardPage } from './pages/OnboardingWizardPage';
import { OpsSettingsPage } from './pages/OpsSettingsPage';
import { OverviewPage } from './pages/OverviewPage';
import { SimulatorPage } from './pages/SimulatorPage';
import {
  TokenAnalyticsPage,
  type AnalyticsInitialScope,
} from './pages/TokenAnalyticsPage';
import { TopUpsPage } from './pages/TopUpsPage';

const WORKSPACE_META: Record<WorkspaceId, { title: string; subtitle: string }> = {
  overview: {
    title: 'FinOps Overview',
    subtitle:
      'Executive spend telemetry, 1P vs. 3P model mix, cache savings, and Cloud Billing reconciliation.',
  },
  analytics: {
    title: 'Token & Cost Analytics',
    subtitle:
      'Scope-filterable FinOps dashboard separating Uncached Input, Cached Input, Output, and Thinking token pricing, burn forecasts, and chargeback showback.',
  },
  hierarchy: {
    title: 'Budget Hierarchy',
    subtitle:
      'Manage Organizations, Business Units, Teams, and Users with live 70/85/90/100% enforcement policies.',
  },
  simulator: {
    title: 'Live Gateway Simulator',
    subtitle:
      'Execute real SSE inference streams through the atomic 5-scope budget engine and Model Armor SDP.',
  },
  models: {
    title: 'Model Catalog & Pricing',
    subtitle:
      'Manage Gemini 4 1P and 3P Vertex AI Model Garden rates, live gateway probes, and 90% Gemini 4 Hydrogen fallback routing.',
  },
  topups: {
    title: 'Top-Up Approvals',
    subtitle: 'Review temporary quota requests or apply immediate Operations emergency overrides.',
  },
  identity: {
    title: 'Identity & Access',
    subtitle:
      'Configure Google Cloud Identity, Microsoft Entra ID, or Generic OIDC, group mapping rules, and instant key revocation.',
  },
  ops: {
    title: 'Operations & Guardrails',
    subtitle:
      'Tune Model Armor SDP enforcement, Redis fail-closed breakers, alert webhooks, and live MDM JSON.',
  },
  audit: {
    title: 'Observability & Audit Logs',
    subtitle:
      'Split-plane FinOps metadata ledger with OTel trace waterfalls and CMEK-restricted SOC prompt audit.',
  },
};

const VALID_WORKSPACES: WorkspaceId[] = [
  'overview',
  'analytics',
  'hierarchy',
  'simulator',
  'models',
  'topups',
  'identity',
  'ops',
  'audit',
];

function readInitialRoute(): { mode: AppMode; workspace: WorkspaceId } {
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get('mode')?.toLowerCase();
  const rawTab = (
    params.get('tab') ||
    params.get('view') ||
    window.location.hash.replace(/^#\/?/, '')
  ).toLowerCase();
  const mode: AppMode = modeParam === 'portal' || rawTab === 'portal' ? 'portal' : 'admin';
  const workspace: WorkspaceId = VALID_WORKSPACES.includes(rawTab as WorkspaceId)
    ? (rawTab as WorkspaceId)
    : 'overview';
  return { mode, workspace };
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
          <p className="mt-1 text-xs text-ink-secondary">{this.state.message}</p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, message: '' })}
            className="ledger-btn-secondary mt-4"
          >
            Reload Workspace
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
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceId>(initial.workspace);
  const [hierarchyFilter, setHierarchyFilter] = useState<'all' | BudgetStatus>('all');
  const [analyticsScope, setAnalyticsScope] = useState<AnalyticsInitialScope | null>(null);
  const [auditInitialPlane, setAuditInitialPlane] = useState<'finops' | 'soc' | 'alerts'>('finops');
  const [pendingTopupsCount, setPendingTopupsCount] = useState(0);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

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

      if (who.authenticated && (who.user?.role === 'developer' || (who.authSource === 'iap' && !who.user))) {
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
  const effectiveWorkspace: WorkspaceId =
    activeWorkspace === 'simulator' && !showSimulator
      ? 'overview'
      : activeWorkspace === 'identity' && !canViewIdentity
        ? 'overview'
        : activeWorkspace === 'ops' && !canViewOps
          ? 'overview'
          : activeWorkspace;

  // Refresh pending top-up badge once authenticated for Ops Console roles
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
      .catch(() => {
        // Ignore when role or transient error blocks badge query
      });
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
    effectiveWorkspace,
    isLiveGateway,
  ]);

  // Keep browser title & URL synchronized when inside main shell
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
    const workspaceTitle =
      effectiveWorkspace === 'simulator' && isLiveGateway
        ? 'Live LLM Console'
        : WORKSPACE_META[effectiveWorkspace].title;
    const title =
      effectiveMode === 'portal'
        ? 'Developer Self-Serve Portal — Antigravity'
        : `${workspaceTitle} — Antigravity FinOps`;
    document.title = title;

    const url = new URL(window.location.href);
    url.searchParams.delete('auth_error');
    url.searchParams.delete('email');
    url.searchParams.set('mode', effectiveMode);
    if (effectiveMode === 'admin') {
      url.searchParams.set('tab', effectiveWorkspace);
      url.searchParams.set('view', effectiveWorkspace);
    } else {
      url.searchParams.set('tab', 'portal');
      url.searchParams.delete('view');
    }
    window.history.replaceState({}, '', url.toString());
  }, [
    booting,
    requiresAuthGate,
    requiresGcpIapAuth,
    isIapAccessPending,
    showOnboardingWizard,
    effectiveMode,
    effectiveWorkspace,
    isLiveGateway,
  ]);

  async function handleAuthenticated(session: AuthSessionResponse) {
    setOnboardingDismissed(false);
    setWizardForcedOpen(false);
    setOnboardingCompleted(session.onboardingCompleted);

    if (session.user.role === 'developer') {
      setMode('portal');
    } else {
      setMode('admin');
      setActiveWorkspace('overview');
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
    setActiveWorkspace('overview');
    await loadBootContext(false);
  }

  function handleOnboardingSkip() {
    setOnboardingDismissed(true);
    setWizardForcedOpen(false);
    setMode('admin');
    setActiveWorkspace('overview');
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

  function handleSelectWorkspace(ws: WorkspaceId) {
    if (ws !== 'hierarchy') setHierarchyFilter('all');
    if (ws !== 'audit') setAuditInitialPlane('finops');
    if (ws !== 'analytics') setAnalyticsScope(null);
    if (ws === 'simulator' && !showSimulator) return;
    if (ws === 'identity' && !canViewIdentity) return;
    if (ws === 'ops' && !canViewOps) return;
    setMode('admin');
    setActiveWorkspace(ws);
  }

  function handleInspectScopeUsage(scopeType: ScopeType, scopeId: string) {
    setAnalyticsScope({ scopeType, scopeId });
    setMode('admin');
    setActiveWorkspace('analytics');
  }

  function handleOverviewNavigate(
    ws: 'analytics' | 'hierarchy' | 'topups' | 'simulator' | 'audit' | 'ops',
    opts?: {
      hierarchyStatusFilter?: 'alert' | 'downgraded' | 'blocked';
      auditPlane?: 'finops' | 'soc' | 'alerts';
    },
  ) {
    if (ws === 'simulator' && !showSimulator) return;
    if (ws === 'ops' && !canViewOps) return;
    if (ws === 'hierarchy' && opts?.hierarchyStatusFilter) {
      setHierarchyFilter(opts.hierarchyStatusFilter);
    }
    if (ws === 'audit') {
      setAuditInitialPlane(opts?.auditPlane ?? 'finops');
    }
    setMode('admin');
    setActiveWorkspace(ws);
  }

  const headerMeta =
    effectiveMode === 'portal'
      ? {
          title: 'Developer Self-Serve Portal',
          subtitle:
            'Inspect your personal & team quotas, generate expiring Phase 1 virtual keys, or configure the Phase 2 loopback OIDC helper.',
        }
      : effectiveWorkspace === 'simulator' && isLiveGateway
        ? {
            title: 'Live LLM Console',
            subtitle:
              'Execute real Vertex AI inference through the LiteLLM Enterprise Gateway, live 5-scope Redis budgets, and Model Armor SDP.',
          }
        : WORKSPACE_META[effectiveWorkspace];

  const transitionKey = effectiveMode === 'portal' ? 'portal' : effectiveWorkspace;

  return (
    <ToastProvider>
      {booting ? (
        <div
          data-testid="app-booting"
          className="mx-auto flex min-h-screen max-w-[1160px] flex-col justify-center px-5 py-10"
        >
          <LoadingLedger rows={4} />
        </div>
      ) : bootError && !capabilities ? (
        <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-5 py-10">
          <ErrorBanner message={bootError} onRetry={() => void loadBootContext(true)} />
        </div>
      ) : requiresAuthGate && capabilities ? (
        <AuthGatePage capabilities={capabilities} onAuthenticated={handleAuthenticated} />
      ) : requiresGcpIapAuth ? (
        <div
          data-testid="gcp-identity-required"
          className="flex min-h-screen items-center justify-center bg-canvas px-5 py-10"
        >
          <div className="ledger-surface max-w-md space-y-4 p-6 text-center">
            <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-[#BFDBFE] bg-[#EFF6FF] text-[#1D4ED8]">
              <Lock className="h-4 w-4" />
            </span>
            <div>
              <h1 className="text-base font-semibold text-ink-primary">
                Google Cloud Identity Sign-In Required
              </h1>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                This deployment enforces <code className="font-mono-tabular">AUTH_MODE=gcp_identity</code>.
                Open this portal through Cloud Run IAP or supply a verified OIDC Bearer token.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadBootContext(true)}
              className="ledger-btn-primary w-full justify-center"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry Session Check
            </button>
          </div>
        </div>
      ) : isIapAccessPending ? (
        <div
          data-testid="iap-access-pending"
          className="flex min-h-screen items-center justify-center bg-canvas px-5 py-10"
        >
          <div className="ledger-surface w-full max-w-[480px] overflow-hidden">
            <div className="border-b border-border bg-surface-subtle/60 px-6 py-4">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono-tabular text-[10.5px] font-semibold tracking-[0.06em] text-status-alert uppercase">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  Group Authorization Required
                </span>
                <StatusTag
                  label={formatIdpProviderLabel(
                    capabilities?.activeIdpProvider ?? 'gcp_cloud_identity',
                  )}
                  tone="cobalt"
                />
              </div>
              <h1 className="mt-2 text-[18px] font-semibold tracking-tight text-ink-primary">
                Access Pending — IdP Group Membership Required
              </h1>
            </div>

            <div className="space-y-4 p-6">
              <div className="rounded-lg border border-border bg-surface-subtle/45 px-3.5 py-2.5">
                <span className="block text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                  Verified Corporate Email
                </span>
                <code
                  data-testid="iap-pending-email"
                  className="mt-0.5 block font-mono-tabular text-[13px] font-semibold text-ink-primary"
                >
                  {whoAmI?.email ?? 'Unknown identity'}
                </code>
              </div>

              <p className="text-xs leading-relaxed text-ink-secondary">
                Your identity was verified by Google Cloud IAP, but access to the Antigravity
                Enterprise Gateway is controlled by enterprise IdP group mappings. Ask your
                organization administrator to add your corporate account to an authorized group in{' '}
                <strong className="font-semibold text-ink-primary">Identity &amp; Access</strong>.
              </p>

              <button
                type="button"
                id="btn-recheck-access"
                data-testid="btn-recheck-access"
                onClick={() => void loadBootContext(true)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-[7px] border border-[#1D4ED8] bg-[#1D4ED8] px-4 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-[#1E40AF]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Re-check Access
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
        <div className="flex min-h-screen bg-canvas text-ink-primary">
          <Sidebar
            mode={effectiveMode}
            activeWorkspace={effectiveWorkspace}
            pendingTopupsCount={pendingTopupsCount}
            health={health}
            billingMonth={new Date().toISOString().slice(0, 7)}
            capabilities={capabilities}
            whoAmI={whoAmI}
            onboardingCompleted={onboardingCompleted}
            canAccessOpsConsole={canAccessOpsConsole}
            signingOut={signingOut}
            mobileOpen={mobileOpen}
            onCloseMobile={() => setMobileOpen(false)}
            onOpenMobile={() => setMobileOpen(true)}
            onSelectWorkspace={handleSelectWorkspace}
            onSwitchMode={(nextMode) => {
              if (nextMode === 'admin' && !canAccessOpsConsole) return;
              setMode(nextMode);
            }}
            onOpenOnboarding={handleOpenOnboarding}
            onSignOut={() => void handleSignOut()}
          />

          <div className="flex min-w-0 flex-1 flex-col">
            {/* Clean Editorial Top Header Bar */}
            <header className="sticky top-0 z-20 border-b border-border bg-canvas/95 backdrop-blur-xs">
              <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 px-5 py-3.5 pl-14 lg:px-8">
                <div className="min-w-0">
                  <h1 className="truncate text-[19px] font-semibold tracking-tight text-ink-primary">
                    {headerMeta.title}
                  </h1>
                  <p className="mt-0.5 truncate text-xs text-ink-secondary">
                    {headerMeta.subtitle}
                  </p>
                </div>
                <div className="hidden shrink-0 items-center gap-2 sm:flex">
                  {isLiveGateway ? (
                    <span className="rounded border border-status-healthy-border bg-status-healthy-bg px-2 py-1 font-mono-tabular text-[10.5px] font-semibold text-status-healthy">
                      LIVE GATEWAY
                    </span>
                  ) : null}
                  {capabilities?.telemetrySource === 'bigquery' ? (
                    <span className="rounded border border-status-healthy-border bg-status-healthy-bg px-2 py-1 font-mono-tabular text-[10.5px] font-semibold text-status-healthy">
                      LIVE BIGQUERY
                    </span>
                  ) : null}
                  <span className="rounded border border-border bg-surface px-2.5 py-1 font-mono-tabular text-[11px] font-medium text-ink-secondary">
                    {effectiveMode === 'portal' ? 'DEVELOPER PORTAL' : 'OPS CONSOLE'}
                  </span>
                </div>
              </div>
            </header>

            {/* Main Workspace Canvas */}
            <main className="mx-auto w-full max-w-[1440px] flex-1 px-5 py-6 lg:px-8">
              <WorkspaceErrorBoundary>
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={transitionKey}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -3 }}
                    transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                  >
                    {effectiveMode === 'portal' ? (
                      <DeveloperPortalPage
                        capabilities={capabilities}
                        initialWhoAmI={whoAmI}
                        onEnrolled={() => loadBootContext(false)}
                      />
                    ) : effectiveWorkspace === 'overview' ? (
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
                    ) : effectiveWorkspace === 'analytics' ? (
                      <TokenAnalyticsPage
                        capabilities={capabilities}
                        userRole={userRole}
                        userTeamId={userTeamId}
                        initialScope={analyticsScope}
                      />
                    ) : effectiveWorkspace === 'hierarchy' ? (
                      <HierarchyPage
                        initialStatusFilter={hierarchyFilter}
                        userRole={userRole}
                        userTeamId={userTeamId}
                        operatorEmail={whoAmI?.user?.email}
                        onInspectUsage={handleInspectScopeUsage}
                      />
                    ) : effectiveWorkspace === 'simulator' && showSimulator ? (
                      <SimulatorPage
                        capabilities={capabilities}
                        onJumpToTopUps={() => {
                          setMode('admin');
                          setActiveWorkspace('topups');
                        }}
                      />
                    ) : effectiveWorkspace === 'models' ? (
                      <ModelsPage userRole={userRole} />
                    ) : effectiveWorkspace === 'topups' ? (
                      <TopUpsPage
                        operatorEmail={whoAmI?.user?.email}
                        userRole={userRole}
                        userTeamId={userTeamId}
                        onPendingCountChange={setPendingTopupsCount}
                      />
                    ) : effectiveWorkspace === 'identity' ? (
                      <IdentityPage />
                    ) : effectiveWorkspace === 'ops' && canViewOps ? (
                      <OpsSettingsPage
                        capabilities={capabilities}
                        isOrgAdmin={isOrgAdmin}
                        onboardingCompleted={onboardingCompleted}
                        operatorEmail={whoAmI?.user?.email}
                        onOpenOnboarding={handleOpenOnboarding}
                        onResetOnboarding={handleResetOnboarding}
                      />
                    ) : (
                      <AuditLogsPage
                        capabilities={capabilities}
                        userRole={userRole}
                        initialPlane={auditInitialPlane}
                      />
                    )}
                  </motion.div>
                </AnimatePresence>
              </WorkspaceErrorBoundary>
            </main>
          </div>
        </div>
      )}
    </ToastProvider>
  );
}

export default App;
