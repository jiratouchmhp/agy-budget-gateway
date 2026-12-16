import { useEffect, useRef, useState } from 'react';
import type { OpsCapabilities, PortalWhoAmIResponse } from '@agy/shared';
import {
  Cpu,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  ShieldCheck,
  Sparkles,
  User,
  Wallet,
  X,
} from 'lucide-react';
import type { HealthResponse } from '../api/client';
import { AntigravityLogo } from './icons/BrandIcons';
import { cn } from '../utils/cn';
import {
  formatAuthModeLabel,
  formatIdpProviderLabel,
  formatRoleLabel,
} from '../utils/format';

export type PrimarySection = 'dashboard' | 'budgets' | 'gateway' | 'access';
export type AppMode = 'admin' | 'portal';

const SIDEBAR_STORAGE_KEY = 'agy.sidebar.collapsed';

interface SidebarProps {
  mode: AppMode;
  activeSection: PrimarySection;
  pendingTopupsCount: number;
  health: HealthResponse | null;
  capabilities?: OpsCapabilities | null;
  whoAmI?: PortalWhoAmIResponse | null;
  onboardingCompleted?: boolean;
  canAccessOpsConsole?: boolean;
  signingOut?: boolean;
  onSelectSection: (section: PrimarySection) => void;
  onSwitchMode: (mode: AppMode) => void;
  onOpenSearch: () => void;
  onOpenOnboarding?: () => void;
  onSignOut?: () => void;
}

function getInitials(nameOrEmail?: string | null): string {
  if (!nameOrEmail) return 'AG';
  const clean = nameOrEmail.split('@')[0].replace(/[._-]+/g, ' ').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase() || 'AG';
}

export function Sidebar({
  mode,
  activeSection,
  pendingTopupsCount,
  health,
  capabilities,
  whoAmI,
  onboardingCompleted = true,
  canAccessOpsConsole = true,
  signingOut = false,
  onSelectSection,
  onSwitchMode,
  onOpenSearch,
  onOpenOnboarding,
  onSignOut,
}: SidebarProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0');
    } catch {
      // Ignore storage failures in restricted browsers
    }
  }, [collapsed]);

  useEffect(() => {
    if (!accountOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (accountRef.current && !accountRef.current.contains(e.target as Node)) {
        setAccountOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAccountOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [accountOpen]);

  const userRole = whoAmI?.user?.role ?? null;
  const isAdminRole =
    !whoAmI?.authenticated || userRole === 'org_admin' || userRole === 'bu_admin';
  const showSetupShortcut =
    Boolean(onOpenOnboarding) &&
    !onboardingCompleted &&
    (userRole === 'org_admin' || capabilities?.authMode === 'dev_open');

  const navItems: Array<{
    id: PrimarySection;
    label: string;
    icon: typeof LayoutDashboard;
    count?: number;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    {
      id: 'budgets',
      label: 'Budgets',
      icon: Wallet,
      count: pendingTopupsCount > 0 ? pendingTopupsCount : undefined,
    },
    { id: 'gateway', label: 'Gateway', icon: Cpu },
    { id: 'access', label: isAdminRole ? 'Access' : 'Audit', icon: ShieldCheck },
  ];

  const identityName =
    whoAmI?.user?.displayName ?? whoAmI?.user?.email ?? whoAmI?.email ?? 'Operator';
  const identityEmail = whoAmI?.user?.email ?? whoAmI?.email ?? '';
  const roleLabel = whoAmI?.user ? formatRoleLabel(whoAmI.user.role) : 'Operator';

  const authPostureLabel = capabilities?.mtlsEnabled
    ? capabilities.allowPhase1StaticKeys
      ? 'mTLS + Pilot Keys'
      : 'mTLS Hardened'
    : capabilities?.allowPhase1StaticKeys === false
      ? 'Phase 1 Closed'
      : 'Pilot Keys Open';

  function renderNavBody(isCompact: boolean, closeMobile?: () => void) {
    return (
      <div className="flex h-full flex-col">
        {/* Brand Header */}
        <div
          className={cn(
            'flex h-16 shrink-0 items-center border-b border-line',
            isCompact ? 'justify-center px-2' : 'justify-between px-4',
          )}
        >
          <button
            type="button"
            id="brand-home-btn"
            onClick={() => {
              if (canAccessOpsConsole) {
                onSwitchMode('admin');
                onSelectSection('dashboard');
              } else {
                onSwitchMode('portal');
              }
              closeMobile?.();
            }}
            title="Antigravity FinOps"
            className="flex min-w-0 items-center gap-2 text-[16px] leading-none font-semibold tracking-[-0.3px] text-ink"
          >
            <AntigravityLogo size={22} className="shrink-0" />
            {!isCompact ? (
              <span className="truncate">
                Antigravity <span className="font-medium text-mid">FinOps</span>
              </span>
            ) : null}
          </button>

          {!closeMobile && !isCompact ? (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              title="Collapse sidebar"
              aria-label="Collapse sidebar"
              className="grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-well hover:text-ink"
            >
              <PanelLeftClose className="size-4" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>

        {/* Quick Search Trigger */}
        {mode === 'admin' ? (
          <div className={cn('px-3 pt-3', isCompact && 'px-2')}>
            <button
              type="button"
              id={closeMobile ? undefined : 'btn-global-search'}
              data-testid={closeMobile ? undefined : 'btn-global-search'}
              onClick={() => {
                closeMobile?.();
                onOpenSearch();
              }}
              title="Search users, teams, business units, or models (⌘K)"
              className={cn(
                'flex h-9 w-full items-center rounded-lg border border-line bg-paper/70 text-mid transition-colors hover:border-line hover:bg-well/70 hover:text-ink',
                isCompact ? 'justify-center px-0' : 'gap-2 px-2.5',
              )}
            >
              <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
              {!isCompact ? (
                <>
                  <span className="flex-1 text-left text-[12.5px] text-muted">Search…</span>
                  <kbd className="rounded border border-line bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted">
                    ⌘K
                  </kbd>
                </>
              ) : null}
            </button>
          </div>
        ) : null}

        {/* Primary Navigation Links */}
        <nav
          aria-label={mode === 'admin' ? 'Primary navigation' : 'Developer portal navigation'}
          className={cn('flex-1 space-y-1 overflow-y-auto px-3 py-3', isCompact && 'px-2')}
        >
          {mode === 'admin' ? (
            navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  id={closeMobile ? undefined : `nav-${item.id}`}
                  data-testid={closeMobile ? undefined : `nav-${item.id}`}
                  onClick={() => {
                    onSelectSection(item.id);
                    closeMobile?.();
                  }}
                  title={isCompact ? item.label : undefined}
                  className={cn(
                    'relative flex h-9 w-full items-center rounded-lg text-[13.5px] font-medium transition-colors',
                    isCompact ? 'justify-center px-0' : 'gap-2.5 px-2.5',
                    isActive
                      ? 'bg-well text-ink'
                      : 'text-mid hover:bg-well/55 hover:text-ink',
                  )}
                >
                  <Icon
                    className={cn('size-4 shrink-0', isActive ? 'text-ink' : 'text-muted')}
                    strokeWidth={1.75}
                  />
                  {!isCompact ? <span className="flex-1 truncate text-left">{item.label}</span> : null}
                  {item.count !== undefined ? (
                    <span
                      data-testid={closeMobile ? undefined : 'nav-topups-badge'}
                      className={cn(
                        'font-mono-tabular text-[11px] font-semibold',
                        isCompact
                          ? 'absolute top-1 right-1 flex size-4 items-center justify-center rounded-full bg-blue-5 text-[9.5px] text-white'
                          : 'rounded-md bg-blue-1/80 px-1.5 py-0.5 text-blue-5',
                      )}
                    >
                      {item.count}
                    </span>
                  ) : null}
                </button>
              );
            })
          ) : (
            <div
              title={isCompact ? 'My Workspace' : undefined}
              className={cn(
                'flex h-9 w-full items-center rounded-lg bg-well text-[13.5px] font-medium text-ink',
                isCompact ? 'justify-center px-0' : 'gap-2.5 px-2.5',
              )}
            >
              <User className="size-4 shrink-0 text-ink" strokeWidth={1.75} />
              {!isCompact ? <span className="truncate">My Workspace</span> : null}
            </div>
          )}

          {showSetupShortcut ? (
            <div className="pt-2">
              <button
                type="button"
                id={closeMobile ? undefined : 'btn-sidebar-setup-wizard'}
                data-testid={closeMobile ? undefined : 'btn-sidebar-setup-wizard'}
                onClick={() => {
                  closeMobile?.();
                  onOpenOnboarding?.();
                }}
                title="Resume Setup Wizard"
                className={cn(
                  'flex h-9 w-full items-center rounded-lg border border-blue-2/80 bg-blue-1/35 text-[12.5px] font-medium text-blue-5 transition-colors hover:bg-blue-1/65',
                  isCompact ? 'justify-center px-0' : 'gap-2 px-2.5',
                )}
              >
                <Sparkles className="size-3.5 shrink-0" strokeWidth={1.75} />
                {!isCompact ? <span className="truncate">Resume Setup</span> : null}
              </button>
            </div>
          ) : null}
        </nav>

        {/* Bottom Utility Stack: Mode Switch + Collapse Expand + User Account */}
        <div className={cn('shrink-0 space-y-2 border-t border-line p-3', isCompact && 'px-2')}>
          {!closeMobile && isCompact ? (
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              title="Expand sidebar"
              aria-label="Expand sidebar"
              className="grid h-8 w-full place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink"
            >
              <PanelLeftOpen className="size-4" strokeWidth={1.75} />
            </button>
          ) : null}

          {canAccessOpsConsole ? (
            isCompact ? (
              <button
                type="button"
                onClick={() => onSwitchMode(mode === 'admin' ? 'portal' : 'admin')}
                title={mode === 'admin' ? 'Switch to Developer Portal' : 'Switch to Ops Console'}
                className="grid h-8 w-full place-items-center rounded-lg border border-line bg-well/60 text-[11px] font-semibold text-mid transition-colors hover:text-ink"
              >
                {mode === 'admin' ? 'Dev' : 'Ops'}
              </button>
            ) : (
              <div
                role="tablist"
                aria-label="Console mode switch"
                className="grid grid-cols-2 rounded-lg border border-line bg-well p-0.5"
              >
                <button
                  type="button"
                  id={closeMobile ? undefined : 'mode-switch-admin'}
                  data-testid={closeMobile ? undefined : 'mode-switch-admin'}
                  role="tab"
                  aria-selected={mode === 'admin'}
                  onClick={() => {
                    onSwitchMode('admin');
                    closeMobile?.();
                  }}
                  className={cn(
                    'rounded-md py-1 text-[12px] font-medium transition-colors',
                    mode === 'admin'
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Console
                </button>
                <button
                  type="button"
                  id={closeMobile ? undefined : 'mode-switch-portal'}
                  data-testid={closeMobile ? undefined : 'mode-switch-portal'}
                  role="tab"
                  aria-selected={mode === 'portal'}
                  onClick={() => {
                    onSwitchMode('portal');
                    closeMobile?.();
                  }}
                  className={cn(
                    'rounded-md py-1 text-[12px] font-medium transition-colors',
                    mode === 'portal'
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Portal
                </button>
              </div>
            )
          ) : null}

          {/* Account Trigger & Popover (Desktop) or Inline Account Block + Sign Out (Mobile Drawer) */}
          {closeMobile ? (
            <div
              data-testid="mobile-sidebar-account"
              className="space-y-2.5 rounded-xl border border-line bg-paper/75 p-2.5"
            >
              <div className="flex items-center gap-2.5">
                <span className="relative grid size-8 shrink-0 place-items-center rounded-full bg-blue-1 text-[12px] font-semibold text-blue-5 ring-1 ring-blue-2">
                  {getInitials(identityName)}
                  <span
                    title={health?.status === 'ok' ? 'System online' : 'Connecting'}
                    className={cn(
                      'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card',
                      health?.status === 'ok' ? 'bg-positive' : 'bg-previous',
                    )}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] font-semibold text-ink">{identityName}</p>
                  {identityEmail ? (
                    <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                      {identityEmail}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-md bg-blue-1/70 px-1.5 py-0.5 text-[10.5px] font-semibold text-blue-5">
                  {roleLabel}
                </span>
                {capabilities ? (
                  <span className="rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid">
                    {formatAuthModeLabel(capabilities.authMode)}
                  </span>
                ) : null}
              </div>

              <div className="space-y-1 border-t border-line pt-2">
                {onOpenOnboarding && (userRole === 'org_admin' || capabilities?.authMode === 'dev_open') ? (
                  <button
                    type="button"
                    onClick={() => {
                      closeMobile();
                      onOpenOnboarding();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] font-medium text-mid hover:bg-well hover:text-ink"
                  >
                    <Sparkles className="size-3.5 text-plot" strokeWidth={1.75} />
                    {onboardingCompleted ? 'Re-open Setup Wizard' : 'Resume Setup Wizard'}
                  </button>
                ) : null}

                {whoAmI?.authSource === 'session' && onSignOut ? (
                  <button
                    type="button"
                    id="btn-mobile-sidebar-signout"
                    data-testid="btn-mobile-sidebar-signout"
                    disabled={signingOut}
                    onClick={() => {
                      closeMobile();
                      onSignOut();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] font-medium text-status-blocked hover:bg-status-blocked-bg/50 disabled:opacity-50"
                  >
                    <LogOut className="size-3.5" strokeWidth={1.75} />
                    {signingOut ? 'Signing out…' : 'Sign Out'}
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <div ref={accountRef} className="relative">
              <button
                type="button"
                id="btn-account-menu"
                data-testid="sidebar-user-card"
                onClick={() => setAccountOpen((v) => !v)}
                aria-expanded={accountOpen}
                aria-label="Account and system status"
                className={cn(
                  'flex w-full items-center rounded-lg py-1.5 text-left transition-colors hover:bg-well/70',
                  isCompact ? 'justify-center px-0' : 'gap-2.5 px-2',
                )}
              >
                <span className="relative grid size-8 shrink-0 place-items-center rounded-full bg-blue-1 text-[12px] font-semibold text-blue-5 ring-1 ring-blue-2">
                  {getInitials(identityName)}
                  <span
                    title={health?.status === 'ok' ? 'System online' : 'Connecting'}
                    className={cn(
                      'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card',
                      health?.status === 'ok' ? 'bg-positive' : 'bg-previous',
                    )}
                  />
                </span>
                {!isCompact ? (
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[12.5px] font-semibold text-ink">{identityName}</p>
                    <p
                      data-testid="sidebar-user-role"
                      className="truncate text-[11px] text-muted"
                    >
                      {roleLabel}
                    </p>
                  </div>
                ) : null}
              </button>

              {accountOpen ? (
                <div
                  className={cn(
                    'absolute bottom-full z-50 mb-2 w-72 rounded-xl border border-line bg-card p-3 shadow-[var(--shadow-popover)]',
                    isCompact ? 'left-0' : 'left-0',
                  )}
                >
                  <div className="border-b border-line pb-2.5">
                    <p className="truncate text-[13px] font-semibold text-ink">{identityName}</p>
                    {identityEmail ? (
                      <p className="truncate font-mono-tabular text-[11px] text-muted">
                        {identityEmail}
                      </p>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-blue-1/70 px-1.5 py-0.5 text-[10.5px] font-semibold text-blue-5">
                        {roleLabel}
                      </span>
                      {capabilities ? (
                        <span
                          data-testid="sidebar-auth-mode-badge"
                          className="rounded-md bg-well px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-medium text-mid"
                        >
                          {formatAuthModeLabel(capabilities.authMode)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="space-y-1.5 border-b border-line py-2.5 text-[11.5px]">
                    <div className="flex items-center justify-between text-mid">
                      <span>Gateway</span>
                      <span className="font-mono-tabular font-medium text-ink">
                        {capabilities?.liveGatewayConnected ? 'Live Vertex PAYG' : 'Local Sim'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-mid">
                      <span>Workstation Auth</span>
                      <span className="font-mono-tabular font-medium text-ink">
                        {authPostureLabel}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-mid">
                      <span>Telemetry</span>
                      <span
                        data-testid="api-health-indicator"
                        className={cn(
                          'font-mono-tabular font-medium',
                          health?.status === 'ok' ? 'text-positive' : 'text-muted',
                        )}
                      >
                        {capabilities?.telemetrySource === 'bigquery'
                          ? 'BigQuery Live'
                          : (health?.dbDriver?.toUpperCase() ?? 'SQL')}
                      </span>
                    </div>
                    {capabilities?.activeIdpProvider ? (
                      <div className="flex items-center justify-between text-mid">
                        <span>Identity</span>
                        <span
                          data-testid="sidebar-idp-provider-badge"
                          className="truncate pl-3 font-medium text-ink"
                        >
                          {formatIdpProviderLabel(capabilities.activeIdpProvider)}
                        </span>
                      </div>
                    ) : null}
                  </div>

                  <div className="mt-2 space-y-1">
                    {onOpenOnboarding && (userRole === 'org_admin' || capabilities?.authMode === 'dev_open') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setAccountOpen(false);
                          onOpenOnboarding();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid hover:bg-well hover:text-ink"
                      >
                        <Sparkles className="size-3.5 text-plot" strokeWidth={1.75} />
                        {onboardingCompleted ? 'Re-open Setup Wizard' : 'Resume Setup Wizard'}
                      </button>
                    ) : null}

                    {whoAmI?.authSource === 'session' && onSignOut ? (
                      <button
                        type="button"
                        id="btn-sidebar-signout"
                        data-testid="btn-sidebar-signout"
                        disabled={signingOut}
                        onClick={() => {
                          setAccountOpen(false);
                          onSignOut();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid hover:bg-well hover:text-status-blocked disabled:opacity-50"
                      >
                        <LogOut className="size-3.5" strokeWidth={1.75} />
                        {signingOut ? 'Signing out…' : 'Sign Out'}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Desktop Left Sidebar */}
      <aside
        aria-label="Workspace sidebar"
        className={cn(
          'sticky top-0 hidden h-screen shrink-0 border-r border-line bg-card transition-[width] duration-150 md:block',
          collapsed ? 'w-[68px]' : 'w-60',
        )}
      >
        {renderNavBody(collapsed)}
      </aside>

      {/* Mobile Slim Top Header */}
      <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center justify-between border-b border-line bg-card/95 px-4 backdrop-blur-xs md:hidden">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            id="mobile-menu-open"
            onClick={() => setMobileOpen(true)}
            aria-label="Open navigation menu"
            className="grid size-9 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
          >
            <Menu className="size-4" strokeWidth={1.75} />
          </button>
          <span className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.3px] text-ink">
            <AntigravityLogo size={20} />
            <span>Antigravity</span>
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {mode === 'admin' ? (
            <button
              type="button"
              onClick={onOpenSearch}
              aria-label="Search"
              className="grid size-9 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
            >
              <Search className="size-4" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      </header>

      {/* Mobile Slide-Over Sidebar Drawer */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-ink/20 backdrop-blur-[1px]"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative z-10 flex h-full w-64 flex-col border-r border-line bg-card shadow-[var(--shadow-popover)]">
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation menu"
              className="absolute top-3.5 right-3 grid size-8 place-items-center rounded-lg text-mid hover:bg-well hover:text-ink"
            >
              <X className="size-4" strokeWidth={1.75} />
            </button>
            {renderNavBody(false, () => setMobileOpen(false))}
          </aside>
        </div>
      ) : null}
    </>
  );
}
