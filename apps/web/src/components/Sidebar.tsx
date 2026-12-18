import { useEffect, useRef, useState } from 'react';
import {
  getRoleCapabilities,
  type OpsCapabilities,
  type PortalWhoAmIResponse,
  type UserRole,
} from '@agy/shared';
import {
  ArrowRight,
  Building2,
  Check,
  ChevronDown,
  ChevronsUpDown,
  Cpu,
  LayoutDashboard,
  ShieldCheck,
  Sparkles,
  User,
  Wallet,
  X,
} from 'lucide-react';
import type { AccessTab } from '../pages/AccessWorkspace';
import type { BudgetsTab } from '../pages/BudgetsWorkspace';
import type { GatewayTab } from '../pages/GatewayWorkspace';
import { cn } from '../utils/cn';
import { formatCurrency, formatPercent, formatSpendPrecise } from '../utils/format';
import { AntigravityLogo } from './icons/BrandIcons';
import { QuotaDonutRing } from './preline/PrelinePrimitives';

export type PrimarySection = 'dashboard' | 'budgets' | 'gateway' | 'access';
export type AppMode = 'admin' | 'portal';

export interface OrgQuotaSummary {
  spendUsd: number;
  limitUsd: number;
  utilizationPct: number;
  orgName: string;
  monthlyUncapped?: boolean;
}

type AccordionGroup = 'budgets' | 'gateway' | 'access';

export interface SidebarProps {
  mode: AppMode;
  activeSection: PrimarySection;
  budgetsTab: BudgetsTab;
  gatewayTab: GatewayTab;
  accessTab: AccessTab;
  pendingTopupsCount: number;
  capabilities?: OpsCapabilities | null;
  whoAmI?: PortalWhoAmIResponse | null;
  orgQuota?: OrgQuotaSummary | null;
  onboardingCompleted?: boolean;
  canAccessOpsConsole?: boolean;
  canViewOps?: boolean;
  canUseConsole?: boolean;
  canViewHealth?: boolean;
  canViewIdentity?: boolean;
  canViewKeys?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectSection: (section: PrimarySection) => void;
  onSelectBudgetsTab: (tab: BudgetsTab) => void;
  onSelectGatewayTab: (tab: GatewayTab) => void;
  onSelectAccessTab: (tab: AccessTab) => void;
  onSwitchMode: (mode: AppMode) => void;
  onOpenOnboarding?: () => void;
}

/**
 * Preline Admin 260px fixed left sidebar (`lg+`) with off-canvas slide-over drawer (`< lg`),
 * expandable navigation accordions, Preline `APPS` blue-tile section, Analytics monthly
 * budget quota donut ring card, and pinned bottom workspace switcher.
 */
export function Sidebar({
  mode,
  activeSection,
  budgetsTab,
  gatewayTab,
  accessTab,
  pendingTopupsCount,
  capabilities,
  whoAmI,
  orgQuota = null,
  onboardingCompleted = true,
  canAccessOpsConsole = true,
  canViewOps = true,
  canUseConsole = true,
  canViewHealth = true,
  canViewIdentity = true,
  canViewKeys = true,
  mobileOpen,
  onCloseMobile,
  onSelectSection,
  onSelectBudgetsTab,
  onSelectGatewayTab,
  onSelectAccessTab,
  onSwitchMode,
  onOpenOnboarding,
}: SidebarProps) {
  const [expanded, setExpanded] = useState<Record<AccordionGroup, boolean>>(() => ({
    budgets: activeSection === 'budgets',
    gateway: activeSection === 'gateway',
    access: activeSection === 'access',
  }));
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const desktopSwitcherRef = useRef<HTMLDivElement>(null);
  const mobileSwitcherRef = useRef<HTMLDivElement>(null);

  // Auto-open the active section's accordion when navigating via URL, Command Palette, or drill-downs.
  useEffect(() => {
    if (activeSection === 'budgets' || activeSection === 'gateway' || activeSection === 'access') {
      setExpanded((prev) => (prev[activeSection] ? prev : { ...prev, [activeSection]: true }));
    }
  }, [activeSection]);

  // Close mobile drawer on Escape
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseMobile();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileOpen, onCloseMobile]);

  // Close workspace switcher popover on outside click / Escape
  useEffect(() => {
    if (!switcherOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inDesktop = desktopSwitcherRef.current?.contains(target) ?? false;
      const inMobile = mobileSwitcherRef.current?.contains(target) ?? false;
      if (!inDesktop && !inMobile) {
        setSwitcherOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSwitcherOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [switcherOpen]);

  const rawRole = whoAmI?.user?.role ?? null;
  const effectiveRole: UserRole | null =
    !whoAmI?.authenticated && capabilities?.authMode === 'dev_open' ? 'org_admin' : rawRole;
  const roleCaps = getRoleCapabilities(effectiveRole);

  const showOpsConsole = canAccessOpsConsole && roleCaps.canViewOrgAndFinops;
  const showIdentity =
    canViewIdentity && (roleCaps.canManageIdentityAndSync || roleCaps.canViewIdentityReadOnly);
  const showRoles = roleCaps.canViewRolesMatrix;
  const showKeys = canViewKeys && roleCaps.canManageDevicesAndKeys;
  const showConsole = canUseConsole && roleCaps.canUseGatewaySimulator;
  const showHealth = canViewHealth && roleCaps.canViewSystemHealth;
  const showSettings =
    canViewOps && (roleCaps.canManageSettingsAndGuardrails || roleCaps.canViewSettingsReadOnly);
  const canOpenWizard =
    Boolean(onOpenOnboarding) &&
    (roleCaps.canManageIdentityAndSync || capabilities?.authMode === 'dev_open');

  const budgetsItems: Array<{ id: BudgetsTab; label: string; count?: number }> = [
    { id: 'structure', label: 'Org & BU Structure' },
    { id: 'people', label: 'People Directory' },
    {
      id: 'approvals',
      label: 'Approvals',
      count: pendingTopupsCount > 0 ? pendingTopupsCount : undefined,
    },
  ];

  const gatewayItems: Array<{ id: GatewayTab; label: string }> = [
    { id: 'models', label: roleCaps.canManageModelsAndVault ? 'Models & Vault' : 'Models' },
    ...(showConsole ? [{ id: 'console' as const, label: 'Test Console' }] : []),
    ...(showHealth ? [{ id: 'health' as const, label: 'System Health' }] : []),
    ...(showSettings ? [{ id: 'ops' as const, label: 'Guardrails & Settings' }] : []),
  ];

  const accessItems: Array<{ id: AccessTab; label: string }> = [
    ...(showIdentity ? [{ id: 'identity' as const, label: 'Identity & SSO' }] : []),
    ...(showRoles ? [{ id: 'roles' as const, label: 'Roles & Permissions' }] : []),
    ...(showKeys ? [{ id: 'keys' as const, label: 'Devices & Keys' }] : []),
    { id: 'audit', label: 'Audit & Traces' },
  ];
  const hasAccessAccordion = accessItems.length > 1;

  const quotaTone: 'primary' | 'alert' | 'blocked' =
    !orgQuota || orgQuota.monthlyUncapped
      ? 'primary'
      : orgQuota.utilizationPct >= 100
        ? 'blocked'
        : orgQuota.utilizationPct >= 80
          ? 'alert'
          : 'primary';

  const orgDisplayName = orgQuota?.orgName?.trim() || 'Enterprise AI Platform';

  function handleGroupTrigger(group: AccordionGroup) {
    if (activeSection === group && mode === 'admin') {
      setExpanded((prev) => ({ ...prev, [group]: !prev[group] }));
    } else {
      onSelectSection(group);
      setExpanded((prev) => ({ ...prev, [group]: true }));
    }
  }

  function renderSidebarInner(isMobile: boolean) {
    const closeIfMobile = isMobile ? onCloseMobile : undefined;

    return (
      <div className="flex h-full flex-col bg-card">
        {/* Top Brand Header (59px, aligned with TopNavbar) */}
        <div className="flex h-[59px] shrink-0 items-center justify-between border-b border-line px-5">
          <button
            type="button"
            id={isMobile ? undefined : 'brand-home-btn'}
            onClick={() => {
              if (showOpsConsole) {
                onSwitchMode('admin');
                onSelectSection('dashboard');
              } else {
                onSwitchMode('portal');
              }
              closeIfMobile?.();
            }}
            className="flex min-w-0 items-center gap-2.5 text-[15.5px] font-semibold tracking-[-0.02em] text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded-md"
          >
            <AntigravityLogo size={22} className="shrink-0" />
            <span className="truncate">
              Antigravity <span className="font-medium text-muted">FinOps</span>
            </span>
          </button>

          {isMobile ? (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close navigation menu"
              className="grid size-8 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              <X className="size-4" strokeWidth={1.8} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {/* Scrollable Primary Nav + APPS Section */}
        <nav
          aria-label={mode === 'admin' ? 'Primary navigation' : 'Developer portal navigation'}
          className="flex-1 overflow-y-auto px-3 py-4"
        >
          {mode === 'admin' ? (
            <div className="space-y-1">
              {/* Dashboard (Direct Link) */}
              <button
                type="button"
                id={isMobile ? undefined : 'nav-dashboard'}
                data-testid={isMobile ? undefined : 'nav-dashboard'}
                onClick={() => {
                  onSelectSection('dashboard');
                  closeIfMobile?.();
                }}
                className={cn(
                  'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  activeSection === 'dashboard'
                    ? 'bg-well text-ink'
                    : 'text-mid hover:bg-well/60 hover:text-ink',
                )}
              >
                <LayoutDashboard
                  className={cn(
                    'size-4 shrink-0',
                    activeSection === 'dashboard' ? 'text-ink' : 'text-muted',
                  )}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span className="flex-1 truncate text-left">Dashboard</span>
              </button>

              {/* Budgets Accordion */}
              <div>
                <button
                  type="button"
                  id={isMobile ? undefined : 'nav-budgets'}
                  data-testid={isMobile ? undefined : 'nav-budgets'}
                  aria-expanded={expanded.budgets}
                  onClick={() => handleGroupTrigger('budgets')}
                  className={cn(
                    'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeSection === 'budgets'
                      ? 'bg-well text-ink'
                      : 'text-mid hover:bg-well/60 hover:text-ink',
                  )}
                >
                  <Wallet
                    className={cn(
                      'size-4 shrink-0',
                      activeSection === 'budgets' ? 'text-ink' : 'text-muted',
                    )}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span className="flex-1 truncate text-left">Budgets</span>
                  {pendingTopupsCount > 0 ? (
                    <span
                      data-testid={isMobile ? undefined : 'nav-topups-badge'}
                      className="preline-badge-count"
                    >
                      {pendingTopupsCount > 99 ? '99+' : pendingTopupsCount}
                    </span>
                  ) : null}
                  <ChevronDown
                    className={cn(
                      'size-3.5 shrink-0 text-muted transition-transform duration-150',
                      expanded.budgets && 'rotate-180',
                    )}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                </button>

                {expanded.budgets ? (
                  <div className="mt-1 ml-[19px] space-y-0.5 border-l border-line pl-3">
                    {budgetsItems.map((child) => {
                      const isChildActive = activeSection === 'budgets' && budgetsTab === child.id;
                      return (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => {
                            onSelectBudgetsTab(child.id);
                            closeIfMobile?.();
                          }}
                          className={cn(
                            'flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                            isChildActive
                              ? 'bg-well font-medium text-ink'
                              : 'text-mid hover:bg-well/55 hover:text-ink',
                          )}
                        >
                          <span className="truncate">{child.label}</span>
                          {child.count !== undefined ? (
                            <span className="preline-badge-count">
                              {child.count > 99 ? '99+' : child.count}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {/* Gateway Accordion */}
              <div>
                <button
                  type="button"
                  id={isMobile ? undefined : 'nav-gateway'}
                  data-testid={isMobile ? undefined : 'nav-gateway'}
                  aria-expanded={expanded.gateway}
                  onClick={() => handleGroupTrigger('gateway')}
                  className={cn(
                    'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeSection === 'gateway'
                      ? 'bg-well text-ink'
                      : 'text-mid hover:bg-well/60 hover:text-ink',
                  )}
                >
                  <Cpu
                    className={cn(
                      'size-4 shrink-0',
                      activeSection === 'gateway' ? 'text-ink' : 'text-muted',
                    )}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span className="flex-1 truncate text-left">Gateway</span>
                  <ChevronDown
                    className={cn(
                      'size-3.5 shrink-0 text-muted transition-transform duration-150',
                      expanded.gateway && 'rotate-180',
                    )}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                </button>

                {expanded.gateway ? (
                  <div className="mt-1 ml-[19px] space-y-0.5 border-l border-line pl-3">
                    {gatewayItems.map((child) => {
                      const isChildActive = activeSection === 'gateway' && gatewayTab === child.id;
                      return (
                        <button
                          key={child.id}
                          type="button"
                          onClick={() => {
                            onSelectGatewayTab(child.id);
                            closeIfMobile?.();
                          }}
                          className={cn(
                            'flex h-8 w-full items-center rounded-lg px-2.5 text-left text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                            isChildActive
                              ? 'bg-well font-medium text-ink'
                              : 'text-mid hover:bg-well/55 hover:text-ink',
                          )}
                        >
                          <span className="truncate">{child.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {/* Access Accordion (or Audit & Traces direct link for non-admin viewers) */}
              {hasAccessAccordion ? (
                <div>
                  <button
                    type="button"
                    id={isMobile ? undefined : 'nav-access'}
                    data-testid={isMobile ? undefined : 'nav-access'}
                    aria-expanded={expanded.access}
                    onClick={() => handleGroupTrigger('access')}
                    className={cn(
                      'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                      activeSection === 'access'
                        ? 'bg-well text-ink'
                        : 'text-mid hover:bg-well/60 hover:text-ink',
                    )}
                  >
                    <ShieldCheck
                      className={cn(
                        'size-4 shrink-0',
                        activeSection === 'access' ? 'text-ink' : 'text-muted',
                      )}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <span className="flex-1 truncate text-left">Access</span>
                    <ChevronDown
                      className={cn(
                        'size-3.5 shrink-0 text-muted transition-transform duration-150',
                        expanded.access && 'rotate-180',
                      )}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                  </button>

                  {expanded.access ? (
                    <div className="mt-1 ml-[19px] space-y-0.5 border-l border-line pl-3">
                      {accessItems.map((child) => {
                        const isChildActive = activeSection === 'access' && accessTab === child.id;
                        return (
                          <button
                            key={child.id}
                            type="button"
                            onClick={() => {
                              onSelectAccessTab(child.id);
                              closeIfMobile?.();
                            }}
                            className={cn(
                              'flex h-8 w-full items-center rounded-lg px-2.5 text-left text-[13px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                              isChildActive
                                ? 'bg-well font-medium text-ink'
                                : 'text-mid hover:bg-well/55 hover:text-ink',
                            )}
                          >
                            <span className="truncate">{child.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : (
                <button
                  type="button"
                  id={isMobile ? undefined : 'nav-access'}
                  data-testid={isMobile ? undefined : 'nav-access'}
                  onClick={() => {
                    onSelectAccessTab('audit');
                    closeIfMobile?.();
                  }}
                  className={cn(
                    'flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeSection === 'access'
                      ? 'bg-well text-ink'
                      : 'text-mid hover:bg-well/60 hover:text-ink',
                  )}
                >
                  <ShieldCheck
                    className={cn(
                      'size-4 shrink-0',
                      activeSection === 'access' ? 'text-ink' : 'text-muted',
                    )}
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span className="flex-1 truncate text-left">Audit &amp; Traces</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-1">
              <div className="flex h-9 w-full items-center gap-2.5 rounded-lg bg-well px-2.5 text-[13.5px] font-medium text-ink">
                <User className="size-4 shrink-0 text-ink" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">My Workspace</span>
              </div>
              {showOpsConsole ? (
                <button
                  type="button"
                  onClick={() => {
                    onSwitchMode('admin');
                    closeIfMobile?.();
                  }}
                  className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] font-medium text-mid transition-colors hover:bg-well/60 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                >
                  <LayoutDashboard className="size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
                  <span className="truncate">Back to Ops Console</span>
                </button>
              ) : null}
            </div>
          )}

          {/* Preline APPS Section: PORTAL & SETUP */}
          <div className="mt-5 border-t border-line pt-4">
            <p className="px-2.5 pb-2 text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Portal &amp; Setup
            </p>
            <div className="space-y-1">
              <button
                type="button"
                id={isMobile ? undefined : 'mode-switch-portal'}
                data-testid={isMobile ? undefined : 'mode-switch-portal'}
                onClick={() => {
                  onSwitchMode('portal');
                  closeIfMobile?.();
                }}
                className={cn(
                  'flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-[13px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  mode === 'portal'
                    ? 'bg-well text-ink'
                    : 'text-mid hover:bg-well/60 hover:text-ink',
                )}
              >
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-md bg-[#155dfc] text-white dark:bg-plot"
                >
                  <User className="size-3.5" strokeWidth={2} />
                </span>
                <span className="flex-1 truncate text-left">My Workspace (Portal)</span>
              </button>

              {canOpenWizard ? (
                <button
                  type="button"
                  id={isMobile ? undefined : 'btn-sidebar-setup-wizard'}
                  data-testid={isMobile ? undefined : 'btn-sidebar-setup-wizard'}
                  onClick={() => {
                    closeIfMobile?.();
                    onOpenOnboarding?.();
                  }}
                  className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2 text-[13px] font-medium text-mid transition-colors hover:bg-well/60 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                >
                  <span
                    aria-hidden="true"
                    className="grid size-6 shrink-0 place-items-center rounded-md bg-[#155dfc] text-white dark:bg-plot"
                  >
                    <Sparkles className="size-3.5" strokeWidth={2} />
                  </span>
                  <span className="flex-1 truncate text-left">Setup Wizard</span>
                  {!onboardingCompleted ? (
                    <span
                      title="Setup incomplete"
                      className="size-2 shrink-0 rounded-full bg-status-alert"
                    />
                  ) : null}
                </button>
              ) : null}
            </div>
          </div>
        </nav>

        {/* Preline Analytics Bottom Monthly Quota Donut Card */}
        {mode === 'admin' && orgQuota ? (
          <div className="shrink-0 px-3 pb-3">
            <div
              data-testid="sidebar-quota-card"
              className="rounded-xl border border-line bg-paper/70 p-3"
            >
              <div className="flex items-center justify-between gap-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-medium text-muted">Org Monthly Budget</p>
                  <p className="mt-0.5 truncate font-mono-tabular text-[12.5px] font-semibold text-ink">
                    {formatSpendPrecise(orgQuota.spendUsd)}{' '}
                    <span className="font-normal text-muted">
                      /{' '}
                      {orgQuota.monthlyUncapped
                        ? 'Uncapped'
                        : formatCurrency(orgQuota.limitUsd, 0)}
                    </span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted tabular-nums-strict">
                    {orgQuota.monthlyUncapped
                      ? 'MTD spend · No cap'
                      : `${formatPercent(orgQuota.utilizationPct, 1)} used MTD`}
                  </p>
                </div>

                <QuotaDonutRing
                  pct={orgQuota.monthlyUncapped ? 0 : orgQuota.utilizationPct}
                  size={42}
                  strokeWidth={4.5}
                  tone={quotaTone}
                />
              </div>

              <button
                type="button"
                onClick={() => {
                  onSelectBudgetsTab('structure');
                  closeIfMobile?.();
                }}
                className="mt-2.5 inline-flex items-center gap-1 text-[11.5px] font-semibold text-plot transition-colors hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 rounded"
              >
                <span>{roleCaps.canEditMemberCaps ? 'Manage caps' : 'View budgets'}</span>
                <ArrowRight className="size-3" strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : null}

        {/* Pinned Bottom Workspace Switcher (61px, Preline Admin style) */}
        <div
          ref={isMobile ? mobileSwitcherRef : desktopSwitcherRef}
          className="relative flex h-[61px] shrink-0 items-center border-t border-line px-3"
        >
          {showOpsConsole ? (
            <>
              <button
                type="button"
                onClick={() => setSwitcherOpen((v) => !v)}
                aria-expanded={switcherOpen}
                aria-haspopup="true"
                aria-label="Switch workspace mode"
                data-testid={isMobile ? undefined : 'sidebar-workspace-switcher'}
                className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-well/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-well text-ink">
                  <Building2 className="size-4" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold text-ink">
                    {orgDisplayName}
                  </span>
                  <span className="block truncate text-[11px] text-muted">
                    {mode === 'admin' ? 'Ops Console' : 'Developer Portal'}
                  </span>
                </span>
                <ChevronsUpDown
                  className="size-4 shrink-0 text-muted"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              </button>

              {switcherOpen ? (
                <div
                  role="menu"
                  aria-label="Workspace mode options"
                  className="absolute right-3 bottom-full left-3 z-50 mb-2 rounded-xl border border-line bg-card p-1.5 shadow-[var(--shadow-popover)]"
                >
                  <p className="px-2.5 py-1 text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                    Switch workspace
                  </p>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={mode === 'admin'}
                    id={isMobile ? undefined : 'mode-switch-admin'}
                    data-testid={isMobile ? undefined : 'mode-switch-admin'}
                    onClick={() => {
                      setSwitcherOpen(false);
                      onSwitchMode('admin');
                      closeIfMobile?.();
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors',
                      mode === 'admin'
                        ? 'bg-well font-semibold text-ink'
                        : 'text-mid hover:bg-well/60 hover:text-ink',
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">Ops Console</span>
                      <span className="block truncate text-[11px] font-normal text-muted">
                        FinOps, budgets &amp; gateway
                      </span>
                    </span>
                    {mode === 'admin' ? (
                      <Check className="size-3.5 shrink-0 text-plot" strokeWidth={2.2} aria-hidden="true" />
                    ) : null}
                  </button>

                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={mode === 'portal'}
                    onClick={() => {
                      setSwitcherOpen(false);
                      onSwitchMode('portal');
                      closeIfMobile?.();
                    }}
                    className={cn(
                      'mt-0.5 flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors',
                      mode === 'portal'
                        ? 'bg-well font-semibold text-ink'
                        : 'text-mid hover:bg-well/60 hover:text-ink',
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">Developer Portal</span>
                      <span className="block truncate text-[11px] font-normal text-muted">
                        Personal quota &amp; device setup
                      </span>
                    </span>
                    {mode === 'portal' ? (
                      <Check className="size-3.5 shrink-0 text-plot" strokeWidth={2.2} aria-hidden="true" />
                    ) : null}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="flex w-full items-center gap-2.5 px-2 py-1.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-well text-ink">
                <Building2 className="size-4" strokeWidth={1.8} aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] font-semibold text-ink">{orgDisplayName}</p>
                <p className="truncate text-[11px] text-muted">Developer Portal</p>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Desktop 260px Fixed Sidebar */}
      <aside
        aria-label="Workspace sidebar"
        className="sticky top-0 hidden h-screen w-[260px] shrink-0 border-r border-line bg-card lg:flex lg:flex-col"
      >
        {renderSidebarInner(false)}
      </aside>

      {/* Mobile Off-Canvas Slide-Over Drawer (< lg) */}
      {mobileOpen ? (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
        >
          <div
            aria-hidden="true"
            className="fixed inset-0 bg-slate-950/35 backdrop-blur-[2px] dark:bg-black/60"
            onClick={onCloseMobile}
          />
          <aside className="relative z-10 flex h-full w-[260px] max-w-[85vw] flex-col border-r border-line bg-card shadow-[var(--shadow-popover)]">
            {renderSidebarInner(true)}
          </aside>
        </div>
      ) : null}
    </>
  );
}
