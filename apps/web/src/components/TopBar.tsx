import { useEffect, useRef, useState } from 'react';
import type { OpsCapabilities, PortalWhoAmIResponse } from '@agy/shared';
import { LogOut, Menu, Search, Sparkles, X } from 'lucide-react';
import type { HealthResponse } from '../api/client';
import { cn } from '../utils/cn';
import {
  formatAuthModeLabel,
  formatIdpProviderLabel,
  formatRoleLabel,
} from '../utils/format';

export type PrimarySection = 'overview' | 'usage' | 'budgets' | 'gateway' | 'access';
export type AppMode = 'admin' | 'portal';

interface TopBarProps {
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

export function TopBar({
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
}: TopBarProps) {
  const [accountOpen, setAccountOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);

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

  const tabs: Array<{ id: PrimarySection; label: string; count?: number }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'usage', label: 'Usage' },
    {
      id: 'budgets',
      label: 'Budgets',
      count: pendingTopupsCount > 0 ? pendingTopupsCount : undefined,
    },
    { id: 'gateway', label: 'Gateway' },
    { id: 'access', label: isAdminRole ? 'Access' : 'Audit' },
  ];

  const identityName = whoAmI?.user?.displayName ?? whoAmI?.user?.email ?? whoAmI?.email ?? 'Operator';
  const identityEmail = whoAmI?.user?.email ?? whoAmI?.email ?? '';

  return (
    <header className="sticky top-0 z-30 flex h-16 shrink-0 items-center border-b border-line bg-card/95 px-4 backdrop-blur-xs sm:px-8">
      <div className="mx-auto flex w-full max-w-[1360px] items-center gap-6 lg:gap-10">
        {/* Brand Wordmark (Pocket Studio Geometry) */}
        <button
          type="button"
          id="brand-home-btn"
          onClick={() => {
            if (canAccessOpsConsole) {
              onSwitchMode('admin');
              onSelectSection('overview');
            } else {
              onSwitchMode('portal');
            }
          }}
          className="flex shrink-0 items-center gap-2 text-[17px] leading-none font-semibold tracking-[-0.3px] text-ink"
        >
          <span>Antigravity</span>
          <span className="grid size-[22px] place-items-center rounded-md bg-plot text-white">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="size-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.3"
            >
              <path d="M5 18L12 5L19 18" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M8 14H16" strokeLinecap="round" />
            </svg>
          </span>
          <span className="font-medium text-mid">FinOps</span>
        </button>

        {/* Primary 5-Tab Horizontal Navigation */}
        {mode === 'admin' ? (
          <nav aria-label="Primary navigation" className="hidden items-center gap-1 md:flex">
            {tabs.map((tab) => {
              const isActive = activeSection === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  id={`nav-${tab.id}`}
                  data-testid={`nav-${tab.id}`}
                  onClick={() => onSelectSection(tab.id)}
                  className={cn(
                    'flex h-9 items-center gap-2 rounded-lg px-3 text-[14px] font-medium transition-colors',
                    isActive
                      ? 'bg-well text-ink'
                      : 'text-mid hover:bg-well/55 hover:text-ink',
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined ? (
                    <span
                      data-testid="nav-topups-badge"
                      className="text-[12px] font-medium text-muted tabular-nums"
                    >
                      {tab.count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        ) : (
          <nav aria-label="Developer portal navigation" className="hidden items-center gap-1 md:flex">
            <span className="flex h-9 items-center rounded-lg bg-well px-3 text-[14px] font-medium text-ink">
              My Workspace
            </span>
          </nav>
        )}

        {/* Right Utility Cluster: Search (⌘K), Mode Toggle, Avatar Popover */}
        <div className="ml-auto flex items-center gap-2 sm:gap-2.5">
          {mode === 'admin' ? (
            <button
              type="button"
              id="btn-global-search"
              data-testid="btn-global-search"
              onClick={onOpenSearch}
              title="Search users, teams, business units, or models (⌘K)"
              className="flex h-9 items-center gap-2 rounded-lg border border-transparent px-2.5 text-mid transition-colors hover:border-line hover:bg-well/60 hover:text-ink"
            >
              <Search className="size-4" strokeWidth={1.75} />
              <span className="hidden text-[13px] text-muted xl:inline">Search…</span>
              <kbd className="hidden rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[10px] text-muted xl:inline">
                ⌘K
              </kbd>
            </button>
          ) : null}

          {canAccessOpsConsole ? (
            <div
              role="tablist"
              aria-label="Console mode switch"
              className="hidden items-center rounded-lg border border-line bg-well p-0.5 sm:flex"
            >
              <button
                type="button"
                id="mode-switch-admin"
                data-testid="mode-switch-admin"
                role="tab"
                aria-selected={mode === 'admin'}
                onClick={() => onSwitchMode('admin')}
                className={cn(
                  'rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
                  mode === 'admin'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Console
              </button>
              <button
                type="button"
                id="mode-switch-portal"
                data-testid="mode-switch-portal"
                role="tab"
                aria-selected={mode === 'portal'}
                onClick={() => onSwitchMode('portal')}
                className={cn(
                  'rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
                  mode === 'portal'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Portal
              </button>
            </div>
          ) : null}

          {/* User Avatar & Account Status Popover */}
          <div ref={accountRef} className="relative">
            <button
              type="button"
              id="btn-account-menu"
              data-testid="sidebar-user-card"
              onClick={() => setAccountOpen((v) => !v)}
              aria-expanded={accountOpen}
              aria-label="Account & system status"
              className="relative grid size-8 place-items-center rounded-full bg-blue-1 text-[12px] font-semibold text-blue-5 ring-1 ring-blue-2 transition-colors hover:bg-blue-2/70"
            >
              {getInitials(identityName)}
              <span
                title={health?.status === 'ok' ? 'System online' : 'Connecting'}
                className={cn(
                  'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card',
                  health?.status === 'ok' ? 'bg-positive' : 'bg-previous',
                )}
              />
            </button>

            {accountOpen ? (
              <div className="absolute right-0 mt-2 w-72 rounded-xl border border-line bg-card p-3 shadow-[var(--shadow-popover)]">
                <div className="border-b border-line pb-2.5">
                  <p className="truncate text-[13px] font-semibold text-ink">{identityName}</p>
                  {identityEmail ? (
                    <p className="truncate font-mono-tabular text-[11px] text-muted">
                      {identityEmail}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid="sidebar-user-role"
                      className="rounded-md bg-blue-1/70 px-1.5 py-0.5 text-[10.5px] font-semibold text-blue-5"
                    >
                      {whoAmI?.user ? formatRoleLabel(whoAmI.user.role) : 'Operator'}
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

                {/* Runtime Health Summary inside Popover (keeps main UI clean) */}
                <div className="space-y-1.5 border-b border-line py-2.5 text-[11.5px]">
                  <div className="flex items-center justify-between text-mid">
                    <span>Gateway</span>
                    <span className="font-mono-tabular font-medium text-ink">
                      {capabilities?.liveGatewayConnected ? 'Live Vertex' : 'Local Sim'}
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
                  {showSetupShortcut ? (
                    <button
                      type="button"
                      id="btn-sidebar-setup-wizard"
                      data-testid="btn-sidebar-setup-wizard"
                      onClick={() => {
                        setAccountOpen(false);
                        onOpenOnboarding?.();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-plot hover:bg-accent-subtle"
                    >
                      <Sparkles className="size-3.5" strokeWidth={1.75} />
                      Resume Setup Wizard
                    </button>
                  ) : null}

                  {canAccessOpsConsole ? (
                    <button
                      type="button"
                      onClick={() => {
                        setAccountOpen(false);
                        onSwitchMode(mode === 'admin' ? 'portal' : 'admin');
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[12.5px] font-medium text-mid hover:bg-well hover:text-ink sm:hidden"
                    >
                      <span>Switch to {mode === 'admin' ? 'Dev Portal' : 'Ops Console'}</span>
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

          {/* Mobile Menu Toggle */}
          {mode === 'admin' ? (
            <button
              type="button"
              id="mobile-menu-open"
              onClick={() => setMobileNavOpen((v) => !v)}
              aria-label="Toggle navigation"
              className="grid size-9 place-items-center rounded-lg text-mid hover:bg-well md:hidden"
            >
              {mobileNavOpen ? (
                <X className="size-4" strokeWidth={1.75} />
              ) : (
                <Menu className="size-4" strokeWidth={1.75} />
              )}
            </button>
          ) : null}
        </div>
      </div>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && mode === 'admin' ? (
        <div className="absolute top-16 right-0 left-0 border-b border-line bg-card px-4 py-3 shadow-[var(--shadow-popover)] md:hidden">
          <div className="flex flex-col gap-1">
            {tabs.map((tab) => {
              const isActive = activeSection === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    onSelectSection(tab.id);
                    setMobileNavOpen(false);
                  }}
                  className={cn(
                    'flex h-10 items-center justify-between rounded-lg px-3 text-[14px] font-medium',
                    isActive ? 'bg-well text-ink' : 'text-mid hover:bg-well/50',
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined ? (
                    <span className="text-[12px] text-muted tabular-nums">{tab.count}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </header>
  );
}
