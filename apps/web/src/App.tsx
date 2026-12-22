import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  getRoleCapabilities,
  type AuthSessionResponse,
  type BudgetStatus,
  type FinOpsStatusClass,
  type OpsCapabilities,
  type PortalWhoAmIResponse,
  type ScopeType,
  type TelemetrySourceId,
  type UsageTimeRange,
  type UserRole,
} from '@agy/shared';
import {
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserPlus,
  X,
} from 'lucide-react';
import {
  getCapabilities,
  getHealth,
  getHierarchy,
  getOnboardingStatus,
  getPortalWhoAmI,
  getTopUpsPage,
  logoutUser,
  onIapSessionExpired,
  onUnauthorizedSession,
  resetOnboarding,
  type HealthResponse,
} from './api/client';
import { ActivityDrawer } from './components/ActivityDrawer';
import { CommandSearchModal } from './components/CommandSearchModal';
import { DeviceApprovalCard } from './components/DeviceApprovalCard';
import { ErrorBanner, LoadingLedger } from './components/PageState';
import {
  Sidebar,
  type AppMode,
  type OrgQuotaSummary,
  type PrimarySection,
} from './components/Sidebar';
import { StatusTag } from './components/StatusTag';
import { ThemeProvider } from './components/ThemeProvider';
import { ToastProvider } from './components/ToastProvider';
import { TopNavbar } from './components/TopNavbar';
import { AccessWorkspace, type AccessTab } from './pages/AccessWorkspace';
import { AuthGatePage } from './pages/AuthGatePage';
import { BudgetsWorkspace, type BudgetsTab } from './pages/BudgetsWorkspace';
import { DashboardPage, type DashboardScopeSelection } from './pages/DashboardPage';
import { GatewayWorkspace, type GatewayTab } from './pages/GatewayWorkspace';
import type { SettingsSubTab } from './pages/OpsSettingsPage';
import { formatIdpProviderLabel, setActiveDisplayCurrency } from './utils/format';

const DeveloperPortalPage = React.lazy(() =>
  import('./pages/DeveloperPortalPage').then((m) => ({ default: m.DeveloperPortalPage })),
);
const OnboardingWizardPage = React.lazy(() =>
  import('./pages/OnboardingWizardPage').then((m) => ({ default: m.OnboardingWizardPage })),
);

const SECTION_TITLES: Record<PrimarySection, string> = {
  dashboard: 'Dashboard',
  budgets: 'Budgets',
  gateway: 'Gateway',
  access: 'Access',
};

const PENDING_DEVICE_APPROVAL_KEY = 'agy.pendingDeviceApproval';
const PENDING_DEVICE_APPROVAL_TTL_MS = 15 * 60 * 1000;

interface DeviceApprovalIntent {
  enrollmentId: string | null;
  userCode: string | null;
}

function savePendingDeviceApproval(intent: DeviceApprovalIntent): void {
  try {
    window.sessionStorage.setItem(
      PENDING_DEVICE_APPROVAL_KEY,
      JSON.stringify({ ...intent, ts: Date.now() }),
    );
  } catch {
    // ignore storage errors in restricted browsers
  }
}

function readPendingDeviceApprovalFromStorage(): DeviceApprovalIntent | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_DEVICE_APPROVAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      enrollmentId?: unknown;
      userCode?: unknown;
      ts?: unknown;
    };
    if (
      typeof parsed.ts !== 'number' ||
      Date.now() - parsed.ts > PENDING_DEVICE_APPROVAL_TTL_MS
    ) {
      window.sessionStorage.removeItem(PENDING_DEVICE_APPROVAL_KEY);
      return null;
    }
    return {
      enrollmentId: typeof parsed.enrollmentId === 'string' && parsed.enrollmentId ? parsed.enrollmentId : null,
      userCode: typeof parsed.userCode === 'string' && parsed.userCode ? parsed.userCode : null,
    };
  } catch {
    return null;
  }
}

function clearPendingDeviceApproval(): void {
  try {
    window.sessionStorage.removeItem(PENDING_DEVICE_APPROVAL_KEY);
  } catch {
    // ignore storage errors
  }
}

type AuditPlane = 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
type ModelsSubView = 'catalog' | 'vault';
type KeysSubView = 'devices' | 'keys';

function readSettingsView(raw: string): SettingsSubTab | null {
  return raw === 'guardrails' || raw === 'workstation' || raw === 'distribution' || raw === 'telemetry'
    ? raw
    : null;
}

function readInitialRoute(): {
  mode: AppMode;
  section: PrimarySection;
  budgetsTab: BudgetsTab;
  gatewayTab: GatewayTab;
  accessTab: AccessTab;
  auditPlane: AuditPlane;
  modelsView: ModelsSubView;
  settingsView: SettingsSubTab;
  keysView: KeysSubView | undefined;
  range: UsageTimeRange;
  month: string | null;
  source: TelemetrySourceId;
  scopeType: ScopeType | null;
  scopeId: string | null;
  budgetsStatus: 'all' | BudgetStatus;
  deviceApproval: DeviceApprovalIntent | null;
} {
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get('mode')?.toLowerCase();
  const rawEnrollmentId = params.get('enrollmentId')?.trim() || null;
  const rawUserCode = params.get('userCode')?.trim() || null;
  let deviceApproval: DeviceApprovalIntent | null = null;
  if (modeParam === 'approve-device') {
    deviceApproval = { enrollmentId: rawEnrollmentId, userCode: rawUserCode };
    savePendingDeviceApproval(deviceApproval);
  } else if (!modeParam && !params.get('tab') && !params.get('view') && !params.get('auth_error')) {
    deviceApproval = readPendingDeviceApprovalFromStorage();
  }
  const rawTabParam = (params.get('tab') || '').toLowerCase();
  const rawViewParam = (params.get('view') || '').toLowerCase();
  const rawTab = (
    rawTabParam ||
    (rawViewParam !== 'catalog' &&
    rawViewParam !== 'vault' &&
    rawViewParam !== 'devices' &&
    rawViewParam !== 'keys' &&
    readSettingsView(rawViewParam) === null
      ? rawViewParam
      : '') ||
    window.location.hash.replace(/^#\/?/, '')
  ).toLowerCase();
  const rawSub = (params.get('sub') || '').toLowerCase();
  const rawPlane = (params.get('plane') || '').toLowerCase();
  const auditPlane: AuditPlane =
    rawPlane === 'finops' ||
    rawPlane === 'tools' ||
    rawPlane === 'soc' ||
    rawPlane === 'alerts' ||
    rawPlane === 'admin'
      ? rawPlane
      : 'finops';
  const modelsView: ModelsSubView = rawViewParam === 'vault' ? 'vault' : 'catalog';
  const settingsView = readSettingsView(rawViewParam) ?? 'guardrails';
  const keysView: KeysSubView | undefined =
    rawViewParam === 'devices' || rawViewParam === 'keys' ? rawViewParam : undefined;
  const rawRange = (params.get('range') || '14d').toLowerCase();
  const range: UsageTimeRange =
    rawRange === '1d' ||
    rawRange === '7d' ||
    rawRange === '14d' ||
    rawRange === '30d' ||
    rawRange === '90d' ||
    rawRange === 'mtd' ||
    rawRange === 'qtd' ||
    rawRange === 'ytd' ||
    rawRange === 'last_month'
      ? rawRange
      : '14d';
  const rawMonth = params.get('month') || '';
  const month = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : null;
  const rawSource = (params.get('source') || 'all').toLowerCase();
  const source: TelemetrySourceId =
    rawSource === 'all' ||
    rawSource === 'custom_logs' ||
    rawSource === 'litellm' ||
    rawSource === 'antigravity_direct'
      ? rawSource
      : 'all';
  const rawScopeType = (params.get('scopeType') || '').toLowerCase();
  const scopeType: ScopeType | null =
    rawScopeType === 'org' ||
    rawScopeType === 'bu' ||
    rawScopeType === 'team' ||
    rawScopeType === 'user'
      ? rawScopeType
      : null;
  const scopeId = params.get('scopeId') || null;
  const rawStatus = (params.get('status') || 'all').toLowerCase();
  const budgetsStatus: 'all' | BudgetStatus =
    rawStatus === 'healthy' ||
    rawStatus === 'alert' ||
    rawStatus === 'downgraded' ||
    rawStatus === 'blocked'
      ? rawStatus
      : 'all';

  const mode: AppMode =
    modeParam === 'portal' || modeParam === 'approve-device' || rawTab === 'portal'
      ? 'portal'
      : 'admin';

  const common = {
    auditPlane,
    modelsView,
    settingsView,
    keysView,
    range,
    month,
    source,
    scopeType,
    scopeId,
    budgetsStatus,
    deviceApproval,
  };

  // Support both clean 4-tab URLs and legacy Overview/Usage/9-tab bookmarks seamlessly
  if (rawTab === 'dashboard' || rawTab === 'overview' || rawTab === 'usage' || rawTab === 'analytics') {
    return { mode, section: 'dashboard', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity', ...common };
  }
  if (rawTab === 'budgets' || rawTab === 'hierarchy') {
    const bt: BudgetsTab = rawSub === 'people' || rawSub === 'approvals' ? rawSub : 'structure';
    return { mode, section: 'budgets', budgetsTab: bt, gatewayTab: 'models', accessTab: 'identity', ...common };
  }
  if (rawTab === 'people') {
    return { mode, section: 'budgets', budgetsTab: 'people', gatewayTab: 'models', accessTab: 'identity', ...common };
  }
  if (rawTab === 'topups' || rawTab === 'approvals') {
    return { mode, section: 'budgets', budgetsTab: 'approvals', gatewayTab: 'models', accessTab: 'identity', ...common };
  }
  if (rawTab === 'gateway' || rawTab === 'models') {
    const gt: GatewayTab =
      rawSub === 'console' || rawSub === 'health' || rawSub === 'ops' ? rawSub : 'models';
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: gt, accessTab: 'identity', ...common };
  }
  if (rawTab === 'simulator' || rawTab === 'console') {
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: 'console', accessTab: 'identity', ...common };
  }
  if (rawTab === 'ops') {
    return { mode, section: 'gateway', budgetsTab: 'structure', gatewayTab: 'ops', accessTab: 'identity', ...common };
  }
  if (rawTab === 'access' || rawTab === 'identity') {
    const at: AccessTab =
      rawSub === 'audit' || rawSub === 'keys' || rawSub === 'roles' ? rawSub : 'identity';
    return { mode, section: 'access', budgetsTab: 'structure', gatewayTab: 'models', accessTab: at, ...common };
  }
  if (rawTab === 'roles') {
    return { mode, section: 'access', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'roles', ...common };
  }
  if (rawTab === 'audit') {
    return { mode, section: 'access', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'audit', ...common };
  }
  return { mode, section: 'dashboard', budgetsTab: 'structure', gatewayTab: 'models', accessTab: 'identity', ...common };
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
  const [budgetsStatusFilter, setBudgetsStatusFilter] = useState<'all' | BudgetStatus>(
    initial.budgetsStatus,
  );
  const [peopleRoleFilter, setPeopleRoleFilter] = useState<UserRole | ''>('');
  const [addUserNonce, setAddUserNonce] = useState(0);
  const [gatewayTab, setGatewayTab] = useState<GatewayTab>(initial.gatewayTab);
  const [modelsSubView, setModelsSubView] = useState<ModelsSubView>(initial.modelsView);
  const [settingsView, setSettingsView] = useState<SettingsSubTab>(initial.settingsView);
  const [accessTab, setAccessTab] = useState<AccessTab>(initial.accessTab);
  const [keysSubView, setKeysSubView] = useState<KeysSubView | undefined>(initial.keysView);
  const [auditInitialPlane, setAuditInitialPlane] = useState<AuditPlane>(initial.auditPlane);
  const [auditInitialStatusClass, setAuditInitialStatusClass] = useState<'' | FinOpsStatusClass>(
    '',
  );
  const [sharedRange, setSharedRange] = useState<UsageTimeRange>(initial.range);
  const [sharedMonth, setSharedMonth] = useState<string | null>(initial.month);
  const [sharedSource, setSharedSource] = useState<TelemetrySourceId>(initial.source);
  const [dashboardScope, setDashboardScope] = useState<DashboardScopeSelection | null>(
    initial.scopeType && initial.scopeId
      ? { scopeType: initial.scopeType, scopeId: initial.scopeId }
      : null,
  );

  const [pendingTopupsCount, setPendingTopupsCount] = useState(0);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [orgQuota, setOrgQuota] = useState<OrgQuotaSummary | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  // Runtime Capabilities, Session & Onboarding State
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<OpsCapabilities | null>(null);
  const [whoAmI, setWhoAmI] = useState<PortalWhoAmIResponse | null>(null);
  const [onboardingCompleted, setOnboardingCompleted] = useState(true);
  const [quickStartDismissed, setQuickStartDismissed] = useState(false);
  const [onboardingWizardOpen, setOnboardingWizardOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [iapSessionExpired, setIapSessionExpired] = useState(false);
  const [deviceApprovalIntent, setDeviceApprovalIntent] = useState<DeviceApprovalIntent | null>(
    initial.deviceApproval,
  );
  const hasSyncedInitialUrlRef = useRef(false);
  const isPopStateSyncRef = useRef(false);
  const prevNavKeyRef = useRef<string>('');

  const loadBootContext = useCallback(async (showSpinner = false) => {
    if (showSpinner) setBooting(true);
    setBootError(null);
    try {
      const [caps, who, h] = await Promise.all([
        getCapabilities(),
        getPortalWhoAmI(),
        getHealth().catch(() => null),
      ]);
      setActiveDisplayCurrency(caps.displayCurrency, caps.exchangeRateToUsd);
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

  // Automatically recover to sign-in gate when a session cookie expires (HTTP 401)
  useEffect(() => {
    return onUnauthorizedSession(() => {
      void loadBootContext(false);
    });
  }, [loadBootContext]);

  // Surface dedicated modal when Cloud Run IAP session expires (HTTP 401 + x-goog-iap-generated-response)
  useEffect(() => {
    return onIapSessionExpired(() => {
      setIapSessionExpired(true);
    });
  }, []);

  // Keep global display currency formatter in sync with capabilities
  useEffect(() => {
    setActiveDisplayCurrency(capabilities?.displayCurrency, capabilities?.exchangeRateToUsd);
  }, [capabilities?.displayCurrency, capabilities?.exchangeRateToUsd]);

  // Restore exact section, workspace sub-tabs, and dashboard filters on browser Back/Forward
  useEffect(() => {
    const handlePopState = () => {
      isPopStateSyncRef.current = true;
      const parsed = readInitialRoute();
      setMode(parsed.mode);
      setActiveSection(parsed.section);
      setBudgetsTab(parsed.budgetsTab);
      setBudgetsStatusFilter(parsed.budgetsStatus);
      setGatewayTab(parsed.gatewayTab);
      setModelsSubView(parsed.modelsView);
      setSettingsView(parsed.settingsView);
      setAccessTab(parsed.accessTab);
      setKeysSubView(parsed.keysView);
      setAuditInitialPlane(parsed.auditPlane);
      setSharedRange(parsed.range);
      setSharedMonth(parsed.month);
      setSharedSource(parsed.source);
      setDashboardScope(
        parsed.scopeType && parsed.scopeId
          ? { scopeType: parsed.scopeType, scopeId: parsed.scopeId }
          : null,
      );
      setDeviceApprovalIntent(parsed.deviceApproval);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const userRole = whoAmI?.user?.role ?? null;
  const userTeamId = whoAmI?.user?.teamId ?? null;
  const currentUserId = whoAmI?.user?.userId ?? null;
  const currentBuId = whoAmI?.user?.buId ?? null;
  const isAuthenticated = whoAmI?.authenticated ?? false;
  const isUnenrolledIap = Boolean(isAuthenticated && whoAmI?.authSource === 'iap' && !whoAmI?.user);
  const isIapAccessPending = Boolean(
    isUnenrolledIap && (capabilities?.unmappedUserPolicy === 'deny' || !whoAmI?.canSelfEnroll),
  );
  const isDevOpenUnauthenticated = !isAuthenticated && capabilities?.authMode === 'dev_open';
  const effectiveRole: UserRole | null = isDevOpenUnauthenticated ? 'org_admin' : userRole;
  const roleCaps = getRoleCapabilities(effectiveRole);
  const isOrgAdmin = effectiveRole === 'org_admin';
  const canAccessOpsConsole = roleCaps.canViewOrgAndFinops && !isUnenrolledIap;
  const isLiveGateway = capabilities?.liveGatewayConnected === true;
  const showSimulator =
    (isLiveGateway || capabilities?.enableGatewaySimulator !== false) &&
    roleCaps.canUseGatewaySimulator;
  const canViewHealth = roleCaps.canViewSystemHealth;
  const canViewIdentity = roleCaps.canManageIdentityAndSync || roleCaps.canViewIdentityReadOnly;
  const canViewKeys = roleCaps.canManageDevicesAndKeys;
  const canViewOps = roleCaps.canManageSettingsAndGuardrails || roleCaps.canViewSettingsReadOnly;
  const canViewAdminAudit = roleCaps.canViewAdminAudit;

  const isAuthGateMode =
    capabilities?.authMode === 'oidc_sso' ||
    capabilities?.authMode === 'local_pilot' ||
    capabilities?.authMode === 'self_serve';
  const requiresAuthGate = isAuthGateMode && !isAuthenticated;
  const requiresGcpIapAuth = capabilities?.authMode === 'gcp_identity' && !isAuthenticated;
  const showDeviceApproval = Boolean(
    deviceApprovalIntent &&
      isAuthenticated &&
      !requiresAuthGate &&
      !requiresGcpIapAuth &&
      !isIapAccessPending &&
      !isUnenrolledIap,
  );
  // Direct Admin Landing: never auto-lock org_admin into the full-screen Setup Wizard on first login.
  // Admins open the Setup Wizard explicitly from the sidebar or the dismissible Quick Start strip.
  const showOnboardingWizard =
    !requiresAuthGate &&
    !requiresGcpIapAuth &&
    !isIapAccessPending &&
    !showDeviceApproval &&
    onboardingWizardOpen;

  const effectiveMode: AppMode = canAccessOpsConsole ? mode : 'portal';
  const isExternalIdpConnected =
    capabilities?.authMode === 'gcp_identity' ||
    capabilities?.authMode === 'oidc_sso' ||
    (Boolean(capabilities?.activeIdpProvider) &&
      capabilities?.activeIdpProvider !== 'standalone_local' &&
      capabilities?.activeIdpProvider !== 'self_serve');
  const showQuickStartStrip =
    effectiveMode === 'admin' &&
    isOrgAdmin &&
    Boolean(capabilities) &&
    !isExternalIdpConnected &&
    !capabilities?.onboardingCompleted &&
    !onboardingCompleted &&
    !quickStartDismissed;

  const resolveDefaultAccessTab = useCallback((): AccessTab => {
    if (canViewIdentity) return 'identity';
    if (canViewKeys) return 'keys';
    return 'roles';
  }, [canViewIdentity, canViewKeys]);

  // Keep active accessTab valid for the signed-in role (e.g. finops_viewer -> 'roles')
  useEffect(() => {
    if (booting || !canAccessOpsConsole) return;
    if (accessTab === 'identity' && !canViewIdentity) {
      setAccessTab(resolveDefaultAccessTab());
    } else if (accessTab === 'keys' && !canViewKeys) {
      setAccessTab(resolveDefaultAccessTab());
    }
  }, [booting, canAccessOpsConsole, accessTab, canViewIdentity, canViewKeys, resolveDefaultAccessTab]);

  // Global ⌘K / Ctrl+K quick search shortcut (Ops Console)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (effectiveMode !== 'admin') return;
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveMode]);

  useEffect(() => {
    if (
      booting ||
      requiresAuthGate ||
      requiresGcpIapAuth ||
      isIapAccessPending ||
      showDeviceApproval ||
      showOnboardingWizard ||
      !canAccessOpsConsole
    ) {
      return;
    }
    let active = true;
    getTopUpsPage({ status: 'pending', page: 1, pageSize: 1 })
      .then((res) => {
        if (active) setPendingTopupsCount(res.total);
      })
      .catch(() => {});
    getHierarchy({ includeUsers: false })
      .then((tree) => {
        if (!active) return;
        const primaryOrg = tree.organizations?.[0];
        if (primaryOrg) {
          setOrgQuota({
            spendUsd: primaryOrg.monthlySpendUsd,
            limitUsd: primaryOrg.effectiveLimitUsd,
            utilizationPct: primaryOrg.utilizationPct,
            orgName: primaryOrg.name,
            monthlyUncapped: primaryOrg.monthlyUncapped,
          });
        }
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
    showDeviceApproval,
    showOnboardingWizard,
    canAccessOpsConsole,
    effectiveMode,
    activeSection,
  ]);

  // Synchronize browser title & clean URL params
  useEffect(() => {
    if (showDeviceApproval) {
      document.title = 'Approve Device — Antigravity FinOps';
      return;
    }
    if (
      booting ||
      requiresAuthGate ||
      requiresGcpIapAuth ||
      isIapAccessPending ||
      showOnboardingWizard ||
      deviceApprovalIntent !== null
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
    url.searchParams.delete('plane');
    if (effectiveMode === 'admin') {
      if (activeSection === 'dashboard') {
        url.searchParams.set('range', sharedRange);
        url.searchParams.set('source', sharedSource);
        if (sharedMonth) {
          url.searchParams.set('month', sharedMonth);
        } else {
          url.searchParams.delete('month');
        }
        if (dashboardScope?.scopeType && dashboardScope?.scopeId) {
          url.searchParams.set('scopeType', dashboardScope.scopeType);
          url.searchParams.set('scopeId', dashboardScope.scopeId);
        } else {
          url.searchParams.delete('scopeType');
          url.searchParams.delete('scopeId');
        }
      } else {
        url.searchParams.delete('range');
        url.searchParams.delete('month');
        url.searchParams.delete('source');
        url.searchParams.delete('scopeType');
        url.searchParams.delete('scopeId');
      }
      if (activeSection === 'budgets') {
        url.searchParams.set('sub', budgetsTab);
        if (budgetsStatusFilter !== 'all') {
          url.searchParams.set('status', budgetsStatusFilter);
        } else {
          url.searchParams.delete('status');
        }
      } else if (activeSection === 'gateway') {
        url.searchParams.set('sub', gatewayTab);
        url.searchParams.delete('status');
        if (gatewayTab === 'models') {
          url.searchParams.set('view', modelsSubView);
        } else if (gatewayTab === 'ops' && settingsView !== 'guardrails') {
          url.searchParams.set('view', settingsView);
        }
      } else if (activeSection === 'access') {
        url.searchParams.set('sub', accessTab);
        url.searchParams.delete('status');
        if (accessTab === 'keys' && keysSubView) {
          url.searchParams.set('view', keysSubView);
        } else if (accessTab === 'audit') {
          url.searchParams.set('plane', auditInitialPlane);
        }
      } else {
        url.searchParams.delete('sub');
        url.searchParams.delete('status');
      }
    } else {
      url.searchParams.delete('sub');
      url.searchParams.delete('status');
      url.searchParams.delete('range');
      url.searchParams.delete('month');
      url.searchParams.delete('source');
      url.searchParams.delete('scopeType');
      url.searchParams.delete('scopeId');
    }
    const nextNavKey = [
      effectiveMode,
      activeSection,
      activeSection === 'budgets' ? budgetsTab : '',
      activeSection === 'gateway' ? gatewayTab : '',
      activeSection === 'gateway' && gatewayTab === 'models' ? modelsSubView : '',
      activeSection === 'gateway' && gatewayTab === 'ops' ? settingsView : '',
      activeSection === 'access' ? accessTab : '',
      activeSection === 'access' && accessTab === 'keys' ? (keysSubView ?? '') : '',
      activeSection === 'access' && accessTab === 'audit' ? auditInitialPlane : '',
      activeSection === 'dashboard' ? `${dashboardScope?.scopeType ?? ''}:${dashboardScope?.scopeId ?? ''}` : '',
      activeSection === 'budgets' ? budgetsStatusFilter : '',
    ].join('|');

    const nextUrl = url.toString();
    if (isPopStateSyncRef.current) {
      isPopStateSyncRef.current = false;
      prevNavKeyRef.current = nextNavKey;
      return;
    }

    if (!hasSyncedInitialUrlRef.current) {
      hasSyncedInitialUrlRef.current = true;
      prevNavKeyRef.current = nextNavKey;
      window.history.replaceState({}, '', nextUrl);
    } else if (nextNavKey !== prevNavKeyRef.current && nextUrl !== window.location.href) {
      prevNavKeyRef.current = nextNavKey;
      window.history.pushState({}, '', nextUrl);
    } else if (nextUrl !== window.location.href) {
      window.history.replaceState({}, '', nextUrl);
    }
  }, [
    booting,
    requiresAuthGate,
    requiresGcpIapAuth,
    isIapAccessPending,
    showDeviceApproval,
    deviceApprovalIntent,
    showOnboardingWizard,
    effectiveMode,
    activeSection,
    sharedRange,
    sharedMonth,
    sharedSource,
    dashboardScope,
    budgetsTab,
    budgetsStatusFilter,
    gatewayTab,
    modelsSubView,
    settingsView,
    accessTab,
    keysSubView,
    auditInitialPlane,
  ]);

  function handleCompleteDeviceApproval() {
    clearPendingDeviceApproval();
    setDeviceApprovalIntent(null);
    setMode('portal');
    const url = new URL(window.location.href);
    url.searchParams.delete('enrollmentId');
    url.searchParams.delete('userCode');
    url.searchParams.set('mode', 'portal');
    url.searchParams.set('tab', 'portal');
    window.history.replaceState({}, '', url.toString());
  }

  async function handleAuthenticated(session: AuthSessionResponse) {
    setQuickStartDismissed(false);
    setOnboardingWizardOpen(false);
    setOnboardingCompleted(session.onboardingCompleted);

    if (session.user.role === 'developer') {
      setMode('portal');
    } else {
      setMode('admin');
      setActiveSection('dashboard');
    }
    await loadBootContext(false);
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await logoutUser();
    } finally {
      setSigningOut(false);
      setOnboardingWizardOpen(false);
      setQuickStartDismissed(false);
      setPeopleRoleFilter('');
      setPendingTopupsCount(0);
      setOrgQuota(null);
      setActivityOpen(false);
      setMobileSidebarOpen(false);
      await loadBootContext(false);
    }
  }

  async function handleOnboardingCompleted() {
    setOnboardingCompleted(true);
    setQuickStartDismissed(true);
    setOnboardingWizardOpen(false);
    setMode('admin');
    setActiveSection('dashboard');
    await loadBootContext(false);
  }

  function handleOnboardingSkip() {
    setOnboardingWizardOpen(false);
    setMode('admin');
    setActiveSection('dashboard');
  }

  function handleOpenOnboarding() {
    setOnboardingWizardOpen(true);
  }

  async function handleResetOnboarding() {
    await resetOnboarding();
    setOnboardingCompleted(false);
    setQuickStartDismissed(false);
    setOnboardingWizardOpen(true);
    await loadBootContext(false);
  }

  function handleSelectSection(section: PrimarySection) {
    if (section !== 'budgets') {
      setBudgetsStatusFilter('all');
      setPeopleRoleFilter('');
    }
    if (section !== 'dashboard') setDashboardScope(null);
    if (section === 'access') {
      if (
        (accessTab === 'identity' && !canViewIdentity) ||
        (accessTab === 'keys' && !canViewKeys)
      ) {
        setAccessTab(resolveDefaultAccessTab());
      }
    }
    setMode('admin');
    setActiveSection(section);
  }

  function handleSelectBudgetsTab(tab: BudgetsTab) {
    setBudgetsStatusFilter('all');
    setPeopleRoleFilter('');
    setDashboardScope(null);
    setBudgetsTab(tab);
    setMode('admin');
    setActiveSection('budgets');
  }

  function handleOpenPeopleWithRole(role?: UserRole) {
    setDashboardScope(null);
    setBudgetsStatusFilter('all');
    setPeopleRoleFilter(role ?? '');
    setBudgetsTab('people');
    setMode('admin');
    setActiveSection('budgets');
  }

  function handleQuickStartAddLocalUser() {
    setDashboardScope(null);
    setBudgetsStatusFilter('all');
    setPeopleRoleFilter('');
    setBudgetsTab('people');
    setMode('admin');
    setActiveSection('budgets');
    setAddUserNonce((n) => n + 1);
  }

  function handleSelectGatewayTab(tab: GatewayTab) {
    setDashboardScope(null);
    setGatewayTab(tab);
    setMode('admin');
    setActiveSection('gateway');
  }

  function handleSelectAccessTab(tab: AccessTab) {
    setDashboardScope(null);
    setAccessTab(tab);
    setMode('admin');
    setActiveSection('access');
  }

  function handleOpenFullAudit(plane?: 'finops' | 'alerts' | 'admin') {
    setDashboardScope(null);
    setAccessTab('audit');
    setAuditInitialPlane(plane ?? 'finops');
    setAuditInitialStatusClass('');
    setMode('admin');
    setActiveSection('access');
  }

  function handleBrandClick() {
    if (canAccessOpsConsole) {
      setMode('admin');
      setDashboardScope(null);
      setActiveSection('dashboard');
    } else {
      setMode('portal');
    }
  }

  function handleInspectScopeUsage(scopeType: ScopeType, scopeId: string) {
    setDashboardScope({ scopeType, scopeId });
    setMode('admin');
    setActiveSection('dashboard');
  }

  function handleDashboardNavigate(
    section: 'budgets' | 'gateway' | 'access',
    opts?: {
      budgetsTab?: BudgetsTab;
      statusFilter?: 'all' | BudgetStatus;
      gatewayTab?: GatewayTab;
      settingsTab?: SettingsSubTab;
      accessTab?: AccessTab;
      auditPlane?: 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
    },
  ) {
    if (opts?.budgetsTab) setBudgetsTab(opts.budgetsTab);
    if (opts?.statusFilter !== undefined) setBudgetsStatusFilter(opts.statusFilter);
    if (opts?.gatewayTab) setGatewayTab(opts.gatewayTab);
    if (opts?.settingsTab) setSettingsView(opts.settingsTab);
    if (opts?.accessTab) setAccessTab(opts.accessTab);
    if (opts?.auditPlane) setAuditInitialPlane(opts.auditPlane);
    setAuditInitialStatusClass('');
    setMode('admin');
    setActiveSection(section);
  }

  return (
    <ThemeProvider>
      <ToastProvider>
        {booting ? (
          <div
            data-testid="app-booting"
            className="mx-auto flex min-h-screen max-w-[1360px] flex-col justify-center bg-canvas px-6 py-10"
          >
            <LoadingLedger rows={4} />
          </div>
        ) : bootError && !capabilities ? (
          <div className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center bg-canvas px-6 py-10">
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
            className="flex min-h-screen items-center justify-center bg-canvas px-5 py-10"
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
        ) : showDeviceApproval && deviceApprovalIntent ? (
          <DeviceApprovalCard
            initialEnrollmentId={deviceApprovalIntent.enrollmentId}
            initialUserCode={deviceApprovalIntent.userCode}
            userEmail={whoAmI?.user?.email ?? whoAmI?.email ?? ''}
            userDisplayName={whoAmI?.user?.displayName ?? null}
            deploymentProfile={capabilities?.deploymentProfile ?? 'enterprise'}
            onDone={handleCompleteDeviceApproval}
          />
        ) : showOnboardingWizard ? (
          <Suspense
            fallback={
              <div className="mx-auto flex min-h-screen max-w-[1360px] flex-col justify-center bg-canvas px-6 py-10">
                <LoadingLedger rows={4} />
              </div>
            }
          >
            <OnboardingWizardPage
              adminEmail={whoAmI?.user?.email ?? whoAmI?.email}
              onSkip={handleOnboardingSkip}
              onCompleted={handleOnboardingCompleted}
            />
          </Suspense>
        ) : (
          <div className="flex min-h-screen bg-canvas text-ink">
            <Sidebar
              mode={effectiveMode}
              activeSection={activeSection}
              budgetsTab={budgetsTab}
              gatewayTab={gatewayTab}
              accessTab={accessTab}
              pendingTopupsCount={pendingTopupsCount}
              capabilities={capabilities}
              whoAmI={whoAmI}
              orgQuota={orgQuota}
              onboardingCompleted={onboardingCompleted}
              isExternalIdpConnected={isExternalIdpConnected}
              canAccessOpsConsole={canAccessOpsConsole}
              canViewOps={canViewOps}
              canUseConsole={showSimulator}
              canViewHealth={canViewHealth}
              canViewIdentity={canViewIdentity}
              canViewKeys={canViewKeys}
              mobileOpen={mobileSidebarOpen}
              onCloseMobile={() => setMobileSidebarOpen(false)}
              onSelectSection={handleSelectSection}
              onSelectBudgetsTab={handleSelectBudgetsTab}
              onSelectGatewayTab={handleSelectGatewayTab}
              onSelectAccessTab={handleSelectAccessTab}
              onSwitchMode={(nextMode) => {
                if (nextMode === 'admin' && !canAccessOpsConsole) return;
                setMode(nextMode);
              }}
              onOpenOnboarding={handleOpenOnboarding}
            />

            <div className="flex min-w-0 flex-1 flex-col">
              <TopNavbar
                mode={effectiveMode}
                activeSection={activeSection}
                pendingTopupsCount={pendingTopupsCount}
                health={health}
                capabilities={capabilities}
                whoAmI={whoAmI}
                onboardingCompleted={onboardingCompleted}
                isExternalIdpConnected={isExternalIdpConnected}
                signingOut={signingOut}
                onOpenMobileMenu={() => setMobileSidebarOpen(true)}
                onOpenSearch={() => setSearchOpen(true)}
                onOpenActivity={() => setActivityOpen(true)}
                onReviewApprovals={() => handleSelectBudgetsTab('approvals')}
                onOpenOnboarding={handleOpenOnboarding}
                onBrandClick={handleBrandClick}
                onSignOut={() => void handleSignOut()}
              />

              <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 sm:px-6 lg:px-7">
                {showQuickStartStrip ? (
                  <div
                    data-testid="quickstart-strip"
                    className="mb-5 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-card px-4 py-2.5 text-xs shadow-[var(--shadow-ledger)]"
                  >
                    <p className="min-w-0 text-mid">
                      <span className="font-semibold text-ink">Starter workspace ready</span>
                      <span className="mx-1.5 text-muted">·</span>
                      <span>Add local users or connect your corporate IdP anytime.</span>
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        id="quickstart-add-local-user"
                        data-testid="quickstart-add-local-user"
                        onClick={handleQuickStartAddLocalUser}
                        className="ledger-btn-primary h-7 px-2.5 text-[11.5px]"
                      >
                        <UserPlus className="size-3.5" strokeWidth={1.8} />
                        Add Local User
                      </button>
                      <button
                        type="button"
                        id="quickstart-connect-idp"
                        data-testid="quickstart-connect-idp"
                        onClick={() => handleSelectAccessTab('identity')}
                        className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                      >
                        <ShieldCheck className="size-3.5" strokeWidth={1.8} />
                        Connect IdP
                      </button>
                      <button
                        type="button"
                        id="quickstart-open-wizard"
                        data-testid="quickstart-open-wizard"
                        onClick={handleOpenOnboarding}
                        className="ledger-btn-secondary h-7 px-2.5 text-[11.5px]"
                      >
                        <Sparkles className="size-3.5" strokeWidth={1.8} />
                        Open Setup Wizard
                      </button>
                      <button
                        type="button"
                        id="quickstart-dismiss"
                        data-testid="quickstart-dismiss"
                        aria-label="Dismiss quick start strip"
                        onClick={() => setQuickStartDismissed(true)}
                        className="grid size-7 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink"
                      >
                        <X className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ) : null}
                <WorkspaceErrorBoundary>
                  {effectiveMode === 'portal' ? (
                    <Suspense fallback={<LoadingLedger rows={5} />}>
                      <DeveloperPortalPage
                        capabilities={capabilities}
                        initialWhoAmI={whoAmI}
                        onEnrolled={() => loadBootContext(false)}
                      />
                    </Suspense>
                  ) : activeSection === 'dashboard' ? (
                    <DashboardPage
                      capabilities={capabilities}
                      approverEmail={whoAmI?.user?.email}
                      userRole={effectiveRole}
                      userTeamId={userTeamId}
                      isOrgAdmin={isOrgAdmin}
                      onboardingCompleted={onboardingCompleted}
                      initialScope={dashboardScope}
                      onScopeChange={setDashboardScope}
                      range={sharedRange}
                      onRangeChange={setSharedRange}
                      month={sharedMonth}
                      onMonthChange={setSharedMonth}
                      telemetrySource={sharedSource}
                      onTelemetrySourceChange={setSharedSource}
                      onNavigate={handleDashboardNavigate}
                      onOpenOnboarding={handleOpenOnboarding}
                      onPendingTopupsChange={setPendingTopupsCount}
                    />
                  ) : activeSection === 'budgets' ? (
                    <BudgetsWorkspace
                      initialTab={budgetsTab}
                      onTabChange={setBudgetsTab}
                      initialStatusFilter={budgetsStatusFilter}
                      initialRoleFilter={peopleRoleFilter}
                      onRoleFilterChange={setPeopleRoleFilter}
                      userRole={effectiveRole}
                      isOrgAdmin={isOrgAdmin}
                      currentUserId={currentUserId}
                      currentBuId={currentBuId}
                      userTeamId={userTeamId}
                      capabilities={capabilities}
                      operatorEmail={whoAmI?.user?.email}
                      pendingTopupsCount={pendingTopupsCount}
                      onPendingCountChange={setPendingTopupsCount}
                      onInspectUsage={handleInspectScopeUsage}
                      onOrgSummaryChange={setOrgQuota}
                      openAddUserNonce={addUserNonce}
                    />
                  ) : activeSection === 'gateway' ? (
                    <GatewayWorkspace
                      initialTab={gatewayTab}
                      onTabChange={setGatewayTab}
                      initialModelsView={modelsSubView}
                      onModelsViewChange={setModelsSubView}
                      settingsTab={settingsView}
                      onSettingsTabChange={setSettingsView}
                      capabilities={capabilities}
                      userRole={effectiveRole}
                      isOrgAdmin={isOrgAdmin}
                      currentBuId={currentBuId}
                      onboardingCompleted={onboardingCompleted}
                      operatorEmail={whoAmI?.user?.email}
                      canViewOps={canViewOps}
                      canUseConsole={showSimulator}
                      onJumpToApprovals={() => {
                        setBudgetsTab('approvals');
                        setActiveSection('budgets');
                      }}
                      onJumpToAuditErrors={() => {
                        setAccessTab('audit');
                        setAuditInitialPlane('finops');
                        setAuditInitialStatusClass('errors');
                        setActiveSection('access');
                      }}
                      onJumpToActiveKeys={() => {
                        setAccessTab('keys');
                        setActiveSection('access');
                      }}
                      onOpenOnboarding={handleOpenOnboarding}
                      onResetOnboarding={handleResetOnboarding}
                      onRefreshCapabilities={() => void loadBootContext(false)}
                    />
                  ) : (
                    <AccessWorkspace
                      initialTab={accessTab}
                      onTabChange={setAccessTab}
                      initialAuditPlane={auditInitialPlane}
                      onAuditPlaneChange={setAuditInitialPlane}
                      initialAuditStatusClass={auditInitialStatusClass}
                      initialKeysView={keysSubView}
                      onKeysViewChange={setKeysSubView}
                      capabilities={capabilities}
                      userRole={effectiveRole}
                      canViewIdentity={canViewIdentity}
                      onOpenPeople={() => handleOpenPeopleWithRole()}
                      onOpenPeopleWithRole={handleOpenPeopleWithRole}
                      onOpenOnboarding={handleOpenOnboarding}
                    />
                  )}
                </WorkspaceErrorBoundary>
              </main>

              {/* Preline Admin Subtle Bottom Footer Bar */}
              <footer className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line bg-card/60 px-4 py-3 text-xs text-muted sm:px-6 lg:px-7">
                <span>Antigravity Enterprise Budget Gateway · PAYG Governance</span>
                {effectiveMode === 'admin' && canViewHealth ? (
                  <button
                    type="button"
                    id="footer-system-health-link"
                    data-testid="footer-system-health-link"
                    onClick={() => handleSelectGatewayTab('health')}
                    className="inline-flex items-center gap-1.5 rounded transition-colors hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                  >
                    <span
                      aria-hidden="true"
                      className={
                        health?.status === 'ok'
                          ? 'size-1.5 rounded-full bg-positive'
                          : 'size-1.5 rounded-full bg-previous'
                      }
                    />
                    <span>
                      System Health:{' '}
                      <span className={health?.status === 'ok' ? 'font-medium text-ink' : undefined}>
                        {health?.status === 'ok' ? 'Operational' : 'Connecting'}
                      </span>
                    </span>
                  </button>
                ) : null}
              </footer>
            </div>

            <CommandSearchModal
              open={searchOpen}
              onClose={() => setSearchOpen(false)}
              onSelectScope={handleInspectScopeUsage}
              onJumpSection={handleSelectSection}
              onSelectModel={() => handleSelectGatewayTab('models')}
            />

            <ActivityDrawer
              open={activityOpen}
              onClose={() => setActivityOpen(false)}
              canViewAdminAudit={canViewAdminAudit}
              onOpenFullAudit={handleOpenFullAudit}
            />
          </div>
        )}
        {iapSessionExpired ? (
          <div
            data-testid="iap-session-expired-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="iap-expired-title"
            className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 px-4 backdrop-blur-[2px] dark:bg-black/60"
          >
            <div className="ledger-surface w-full max-w-md space-y-4 p-6">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent-border bg-accent-subtle text-plot">
                  <Lock className="h-4 w-4" strokeWidth={1.75} />
                </span>
                <div className="min-w-0">
                  <h2
                    id="iap-expired-title"
                    className="text-[15px] font-semibold text-ink"
                  >
                    Your Google Cloud session expired
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-mid">
                    Your Identity-Aware Proxy (IAP) sign-in timed out. Sign in again to refresh your
                    session and continue where you left off.
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
                <button
                  type="button"
                  id="btn-iap-signin-again"
                  data-testid="btn-iap-signin-again"
                  onClick={() => window.location.reload()}
                  className="ledger-btn-primary"
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Sign in again
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
