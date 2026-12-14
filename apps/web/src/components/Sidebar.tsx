import React, { useState } from 'react';
import type { OpsCapabilities, PortalWhoAmIResponse } from '@agy/shared';
import { LogOut, Menu, X } from 'lucide-react';
import type { HealthResponse } from '../api/client';
import {
  formatAuthModeLabel,
  formatIdpProviderLabel,
  formatRoleLabel,
} from '../utils/format';
import {
  ActivityIcon,
  ChartBarIcon,
  CheckSquareIcon,
  CpuIcon,
  KeyRoundIcon,
  LayersIcon,
  PieChartIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SparklesIcon,
  TerminalIcon,
  UserCheckIcon,
} from './icons/ShadcnIcons';

export type WorkspaceId =
  | 'overview'
  | 'analytics'
  | 'hierarchy'
  | 'simulator'
  | 'models'
  | 'topups'
  | 'identity'
  | 'ops'
  | 'audit';

export type AppMode = 'admin' | 'portal';

interface NavGroup {
  label: string;
  items: Array<{
    id: WorkspaceId;
    label: string;
    renderIcon: (active: boolean) => React.ReactNode;
    badge?: number;
    pill?: string;
  }>;
}

interface SidebarProps {
  mode: AppMode;
  activeWorkspace: WorkspaceId;
  pendingTopupsCount: number;
  health: HealthResponse | null;
  billingMonth: string | null;
  capabilities?: OpsCapabilities | null;
  whoAmI?: PortalWhoAmIResponse | null;
  onboardingCompleted?: boolean;
  canAccessOpsConsole?: boolean;
  signingOut?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onOpenMobile: () => void;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onSwitchMode: (mode: AppMode) => void;
  onOpenOnboarding?: () => void;
  onSignOut?: () => void;
}

export function Sidebar({
  mode,
  activeWorkspace,
  pendingTopupsCount,
  health,
  billingMonth,
  capabilities,
  whoAmI,
  onboardingCompleted = true,
  canAccessOpsConsole = true,
  signingOut = false,
  mobileOpen,
  onCloseMobile,
  onOpenMobile,
  onSelectWorkspace,
  onSwitchMode,
  onOpenOnboarding,
  onSignOut,
}: SidebarProps) {
  const [hoveredNav, setHoveredNav] = useState<string | null>(null);

  const isLiveGateway = capabilities?.liveGatewayConnected === true;
  const userRole = whoAmI?.user?.role ?? null;
  const isAdminRole =
    !whoAmI?.authenticated || userRole === 'org_admin' || userRole === 'bu_admin';
  const canViewIdentity = isAdminRole;
  const canViewOps = isAdminRole;
  const canUseSimulator =
    (isLiveGateway || capabilities?.enableGatewaySimulator !== false) &&
    (!whoAmI?.authenticated || userRole !== 'finops_viewer');
  const showSetupShortcut =
    Boolean(onOpenOnboarding) &&
    !onboardingCompleted &&
    (userRole === 'org_admin' || capabilities?.authMode === 'dev_open');

  const navGroups: NavGroup[] = [
    {
      label: 'FinOps Governance',
      items: [
        {
          id: 'overview',
          label: 'Overview',
          renderIcon: (anim) => <ChartBarIcon animate={anim} className="size-4" />,
        },
        {
          id: 'analytics',
          label: 'Token & Cost Analytics',
          renderIcon: (anim) => <PieChartIcon animate={anim} className="size-4" />,
        },
        {
          id: 'hierarchy',
          label: 'Budget Hierarchy',
          renderIcon: (anim) => <LayersIcon animate={anim} className="size-4" />,
        },
        {
          id: 'topups',
          label: 'Top-Up Approvals',
          renderIcon: (anim) => <CheckSquareIcon animate={anim} className="size-4" />,
          badge: pendingTopupsCount > 0 ? pendingTopupsCount : undefined,
        },
      ],
    },
    {
      label: 'Gateway & Models',
      items: [
        ...(canUseSimulator
          ? [
              {
                id: 'simulator' as WorkspaceId,
                label: isLiveGateway ? 'Live LLM Console' : 'Live Simulator',
                renderIcon: (anim: boolean) => <TerminalIcon animate={anim} className="size-4" />,
                pill: isLiveGateway ? 'LIVE' : undefined,
              },
            ]
          : []),
        {
          id: 'models',
          label: 'Model Catalog',
          renderIcon: (anim) => <CpuIcon animate={anim} className="size-4" />,
        },
        ...(canViewOps
          ? [
              {
                id: 'ops' as WorkspaceId,
                label: 'Ops & Guardrails',
                renderIcon: (anim: boolean) => <SlidersIcon animate={anim} className="size-4" />,
              },
            ]
          : []),
      ],
    },
    {
      label: 'Security & Audit',
      items: [
        ...(canViewIdentity
          ? [
              {
                id: 'identity' as WorkspaceId,
                label: 'Identity & Access',
                renderIcon: (anim: boolean) => <UserCheckIcon animate={anim} className="size-4" />,
              },
            ]
          : []),
        {
          id: 'audit',
          label: 'Observability & Audit',
          renderIcon: (anim) => <ActivityIcon animate={anim} className="size-4" />,
        },
      ],
    },
  ];

  const railContent = (
    <div className="flex h-full flex-col bg-card">
      {/* Crisp Brand Header */}
      <div className="flex h-16 items-center justify-between border-b border-line px-4">
        <button
          type="button"
          id="brand-home-btn"
          onClick={() => {
            if (canAccessOpsConsole) {
              onSwitchMode('admin');
              onSelectWorkspace('overview');
            } else {
              onSwitchMode('portal');
            }
            onCloseMobile();
          }}
          className="flex items-center gap-2.5 text-left"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-plot text-white shadow-[0_2px_6px_rgb(46_111_255/0.28)]">
            <svg
              viewBox="0 0 24 24"
              className="h-4 w-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
            >
              <path d="M4 18L12 5L20 18" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M7.5 14H16.5" strokeLinecap="round" />
              <path d="M5 18H19" strokeLinecap="round" />
            </svg>
          </span>
          <div className="leading-tight">
            <span className="block text-[14.5px] font-semibold tracking-[-0.3px] text-ink">
              Antigravity
            </span>
            <span className="block text-[10.5px] font-medium text-muted">
              {mode === 'admin' ? 'Enterprise FinOps' : 'Developer Portal'}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation"
          className="rounded-lg p-1.5 text-muted hover:bg-well hover:text-ink lg:hidden"
        >
          <X className="h-4 w-4" strokeWidth={1.75} />
        </button>
      </div>

      {/* Navigation Links */}
      <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-3 py-4">
        {mode === 'admin' ? (
          <div className="space-y-5">
            {navGroups.map((group) => (
              <div key={group.label}>
                <p className="mb-1.5 px-3 text-[10.5px] font-semibold tracking-[0.06em] text-muted uppercase">
                  {group.label}
                </p>
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = activeWorkspace === item.id;
                    const isHovered = hoveredNav === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          id={`nav-${item.id}`}
                          data-testid={`nav-${item.id}`}
                          onMouseEnter={() => setHoveredNav(item.id)}
                          onMouseLeave={() => setHoveredNav((cur) => (cur === item.id ? null : cur))}
                          onClick={() => {
                            onSelectWorkspace(item.id);
                            onCloseMobile();
                          }}
                          className={`flex h-9 w-full items-center justify-between rounded-lg px-3 text-[13.5px] transition-colors ${
                            isActive
                              ? 'bg-well font-semibold text-ink'
                              : 'font-medium text-mid hover:bg-well/65 hover:text-ink'
                          }`}
                        >
                          <span className="flex items-center gap-2.5 truncate">
                            <span className={isActive ? 'text-plot' : 'text-muted'}>
                              {item.renderIcon(isHovered)}
                            </span>
                            <span className="truncate">{item.label}</span>
                          </span>
                          {item.badge !== undefined ? (
                            <span
                              data-testid="nav-topups-badge"
                              className="font-mono-tabular rounded-md border border-status-alert-border bg-status-alert-bg px-1.5 py-0.5 text-[10.5px] font-semibold text-status-alert"
                            >
                              {item.badge}
                            </span>
                          ) : item.pill ? (
                            <span
                              data-testid={`nav-${item.id}-pill`}
                              className="font-mono-tabular rounded-md bg-positive-soft px-1.5 py-0.5 text-[9.5px] font-semibold tracking-wider text-positive uppercase"
                            >
                              {item.pill}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="mb-1.5 px-3 text-[10.5px] font-semibold tracking-[0.06em] text-muted uppercase">
                Self-Serve Workspace
              </p>
              <div
                onMouseEnter={() => setHoveredNav('portal-keys')}
                onMouseLeave={() => setHoveredNav(null)}
                className="flex h-9 items-center rounded-lg bg-well px-3 text-[13.5px] font-semibold text-ink"
              >
                <span className="flex items-center gap-2.5">
                  <KeyRoundIcon
                    animate={hoveredNav === 'portal-keys'}
                    className="size-4 text-plot"
                  />
                  My Quota &amp; Keys
                </span>
              </div>
            </div>
            <div className="rounded-xl border border-line bg-paper p-3.5 text-xs leading-relaxed text-mid">
              <div className="flex items-center gap-1.5 font-semibold text-ink">
                <ShieldCheckIcon className="size-3.5 text-plot" />
                {capabilities?.activeIdpProvider
                  ? formatIdpProviderLabel(capabilities.activeIdpProvider)
                  : 'Identity Bound'}
              </div>
              <p className="mt-1 text-[11.5px] text-muted">
                Every personal or loopback key inherits your Business Unit and Team budget
                hierarchy automatically.
              </p>
            </div>
          </div>
        )}
      </nav>

      {/* Bottom Setup Shortcut, Mode Switcher, Identity & Runtime Status */}
      <div className="space-y-3 border-t border-line bg-card p-3">
        {showSetupShortcut ? (
          <button
            type="button"
            id="btn-sidebar-setup-wizard"
            data-testid="btn-sidebar-setup-wizard"
            onMouseEnter={() => setHoveredNav('setup')}
            onMouseLeave={() => setHoveredNav(null)}
            onClick={() => {
              onOpenOnboarding?.();
              onCloseMobile();
            }}
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-accent-border bg-accent-subtle px-2.5 py-2 text-left text-xs font-semibold text-blue-5 transition-colors hover:bg-blue-1/70"
          >
            <span className="flex items-center gap-2 truncate">
              <SparklesIcon animate={hoveredNav === 'setup'} className="size-3.5 shrink-0 text-plot" />
              <span className="truncate">Resume Setup Wizard</span>
            </span>
            <span className="font-mono-tabular text-[10px] uppercase">4 Steps</span>
          </button>
        ) : null}

        {canAccessOpsConsole ? (
          <div>
            <p className="mb-1.5 px-1 text-[10px] font-semibold tracking-[0.06em] text-muted uppercase">
              Experience Mode
            </p>
            <div
              role="tablist"
              aria-label="Console mode switch"
              className="grid grid-cols-2 rounded-lg border border-line bg-well p-0.5"
            >
              <button
                type="button"
                id="mode-switch-admin"
                data-testid="mode-switch-admin"
                role="tab"
                aria-selected={mode === 'admin'}
                onClick={() => {
                  onSwitchMode('admin');
                  onCloseMobile();
                }}
                className={`rounded-md px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                  mode === 'admin'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                Ops Console
              </button>
              <button
                type="button"
                id="mode-switch-portal"
                data-testid="mode-switch-portal"
                role="tab"
                aria-selected={mode === 'portal'}
                onClick={() => {
                  onSwitchMode('portal');
                  onCloseMobile();
                }}
                className={`rounded-md px-2 py-1.5 text-[11.5px] font-medium transition-colors ${
                  mode === 'portal'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink'
                }`}
              >
                Dev Portal
              </button>
            </div>
          </div>
        ) : null}

        {whoAmI?.authenticated && (whoAmI.user || whoAmI.email) ? (
          <div
            data-testid="sidebar-user-card"
            className="rounded-xl border border-line bg-paper p-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono-tabular text-[11px] font-medium text-ink">
                {whoAmI.user?.email ?? whoAmI.email}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span
                data-testid="sidebar-user-role"
                className="inline-flex items-center rounded-md border border-accent-border bg-accent-subtle px-1.5 py-0.5 text-[10px] font-semibold text-blue-5"
              >
                {whoAmI.user ? formatRoleLabel(whoAmI.user.role) : 'IAP Pending'}
              </span>
              {whoAmI.authSource === 'session' && onSignOut ? (
                <button
                  type="button"
                  id="btn-sidebar-signout"
                  data-testid="btn-sidebar-signout"
                  disabled={signingOut}
                  onClick={() => onSignOut()}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-mid transition-colors hover:bg-well hover:text-status-blocked disabled:opacity-50"
                >
                  <LogOut className="h-3 w-3" strokeWidth={1.75} />
                  {signingOut ? 'Signing out…' : 'Sign Out'}
                </button>
              ) : (
                <span className="font-mono-tabular text-[10px] text-muted uppercase">
                  {whoAmI.authSource}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {capabilities ? (
          <div
            data-testid="sidebar-auth-badges"
            className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-line bg-paper px-2 py-1.5 text-[10px]"
          >
            <span
              data-testid="sidebar-auth-mode-badge"
              className="rounded-md border border-accent-border bg-accent-subtle px-1.5 py-0.5 font-mono-tabular font-semibold text-blue-5"
            >
              {formatAuthModeLabel(capabilities.authMode)}
            </span>
            <span
              data-testid="sidebar-idp-provider-badge"
              className="truncate font-medium text-mid"
              title={formatIdpProviderLabel(capabilities.activeIdpProvider)}
            >
              {formatIdpProviderLabel(capabilities.activeIdpProvider)}
            </span>
          </div>
        ) : null}

        <div className="flex items-center justify-between px-1 text-[11px] text-muted">
          <span className="truncate font-mono-tabular">
            {billingMonth ? `Period ${billingMonth}` : 'Live Ledger'}
          </span>
          <span
            data-testid="api-health-indicator"
            className={`font-mono-tabular font-medium ${
              health?.status === 'ok' ? 'text-positive' : 'text-muted'
            }`}
          >
            {health?.status === 'ok'
              ? capabilities?.telemetrySource === 'bigquery'
                ? 'BQ LIVE'
                : (health.dbDriver?.toUpperCase() ?? 'API OK')
              : 'Connecting'}
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Mobile Header Button */}
      <button
        type="button"
        id="mobile-menu-open"
        onClick={onOpenMobile}
        aria-label="Open navigation menu"
        className="fixed top-3.5 left-3.5 z-30 rounded-lg border border-line bg-card p-2 text-ink shadow-[var(--shadow-ledger)] lg:hidden"
      >
        <Menu className="h-4 w-4" strokeWidth={1.75} />
      </button>

      {/* Desktop Fixed Rail */}
      <aside className="hidden w-[248px] shrink-0 border-r border-line bg-card lg:block">
        <div className="sticky top-0 h-screen">{railContent}</div>
      </aside>

      {/* Mobile Drawer Overlay */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            onClick={onCloseMobile}
            className="fixed inset-0 bg-ink/30 backdrop-blur-[1px]"
          />
          <aside className="relative z-10 w-[260px] max-w-[82vw] border-r border-line bg-card shadow-xl">
            {railContent}
          </aside>
        </div>
      ) : null}
    </>
  );
}
