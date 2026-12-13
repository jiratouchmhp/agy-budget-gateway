import React from 'react';
import {
  Activity,
  BarChart3,
  CheckSquare,
  Cpu,
  KeyRound,
  Layers,
  Menu,
  ShieldCheck,
  Sliders,
  Terminal,
  UserCheck,
  X,
} from 'lucide-react';
import type { HealthResponse } from '../api/client';

export type WorkspaceId =
  | 'overview'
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
    icon: React.ReactNode;
    badge?: number;
  }>;
}

interface SidebarProps {
  mode: AppMode;
  activeWorkspace: WorkspaceId;
  pendingTopupsCount: number;
  health: HealthResponse | null;
  billingMonth: string | null;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onOpenMobile: () => void;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onSwitchMode: (mode: AppMode) => void;
}

export function Sidebar({
  mode,
  activeWorkspace,
  pendingTopupsCount,
  health,
  billingMonth,
  mobileOpen,
  onCloseMobile,
  onOpenMobile,
  onSelectWorkspace,
  onSwitchMode,
}: SidebarProps) {
  const navGroups: NavGroup[] = [
    {
      label: 'FinOps Governance',
      items: [
        { id: 'overview', label: 'Overview', icon: <BarChart3 className="h-4 w-4" /> },
        { id: 'hierarchy', label: 'Budget Hierarchy', icon: <Layers className="h-4 w-4" /> },
        {
          id: 'topups',
          label: 'Top-Up Approvals',
          icon: <CheckSquare className="h-4 w-4" />,
          badge: pendingTopupsCount > 0 ? pendingTopupsCount : undefined,
        },
      ],
    },
    {
      label: 'Gateway & Models',
      items: [
        { id: 'simulator', label: 'Live Simulator', icon: <Terminal className="h-4 w-4" /> },
        { id: 'models', label: 'Model Catalog', icon: <Cpu className="h-4 w-4" /> },
        { id: 'ops', label: 'Ops & Guardrails', icon: <Sliders className="h-4 w-4" /> },
      ],
    },
    {
      label: 'Security & Audit',
      items: [
        { id: 'identity', label: 'Identity & Access', icon: <UserCheck className="h-4 w-4" /> },
        { id: 'audit', label: 'Observability & Audit', icon: <Activity className="h-4 w-4" /> },
      ],
    },
  ];

  const railContent = (
    <div className="flex h-full flex-col bg-canvas">
      {/* Editorial Brand Header */}
      <div className="flex h-14 items-center justify-between border-b border-border px-4">
        <button
          type="button"
          id="brand-home-btn"
          onClick={() => {
            onSwitchMode('admin');
            onSelectWorkspace('overview');
            onCloseMobile();
          }}
          className="flex items-center gap-2.5 text-left"
        >
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent text-white">
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.1">
              <path d="M4 18L12 5L20 18" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M7.5 14H16.5" strokeLinecap="round" />
              <path d="M5 18H19" strokeLinecap="round" />
            </svg>
          </span>
          <div className="leading-tight">
            <span className="block text-[13.5px] font-semibold tracking-tight text-ink-primary">
              Antigravity
            </span>
            <span className="block text-[10.5px] font-medium text-ink-muted">
              {mode === 'admin' ? 'Enterprise FinOps' : 'Developer Portal'}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation"
          className="rounded p-1 text-ink-muted hover:bg-surface-subtle lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Navigation Links */}
      <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-3 py-4">
        {mode === 'admin' ? (
          <div className="space-y-5">
            {navGroups.map((group) => (
              <div key={group.label}>
                <p className="mb-1.5 px-2.5 text-[10.5px] font-semibold tracking-[0.07em] text-ink-muted uppercase">
                  {group.label}
                </p>
                <ul className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = activeWorkspace === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          id={`nav-${item.id}`}
                          data-testid={`nav-${item.id}`}
                          onClick={() => {
                            onSelectWorkspace(item.id);
                            onCloseMobile();
                          }}
                          className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-[13px] transition-colors ${
                            isActive
                              ? 'bg-surface font-semibold text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)] ring-1 ring-border'
                              : 'font-medium text-ink-secondary hover:bg-surface-subtle hover:text-ink-primary'
                          }`}
                        >
                          <span className="flex items-center gap-2.5 truncate">
                            <span className={isActive ? 'text-accent' : 'text-ink-muted'}>
                              {item.icon}
                            </span>
                            <span className="truncate">{item.label}</span>
                          </span>
                          {item.badge !== undefined ? (
                            <span
                              data-testid="nav-topups-badge"
                              className="font-mono-tabular rounded border border-status-alert-border bg-status-alert-bg px-1.5 py-0.5 text-[10.5px] font-semibold text-status-alert"
                            >
                              {item.badge}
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
              <p className="mb-1.5 px-2.5 text-[10.5px] font-semibold tracking-[0.07em] text-ink-muted uppercase">
                Self-Serve Workspace
              </p>
              <div className="rounded-md bg-surface px-2.5 py-2 text-[13px] font-semibold text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)] ring-1 ring-border">
                <span className="flex items-center gap-2.5">
                  <KeyRound className="h-4 w-4 text-accent" />
                  My Quota &amp; Keys
                </span>
              </div>
            </div>
            <div className="rounded-lg border border-border bg-surface p-3 text-xs leading-relaxed text-ink-secondary">
              <div className="flex items-center gap-1.5 font-semibold text-ink-primary">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                SSO Identity Bound
              </div>
              <p className="mt-1 text-[11.5px] text-ink-muted">
                Every personal or loopback key inherits your Entra ID / Cloud Identity Business Unit
                and Team budget hierarchy automatically.
              </p>
            </div>
          </div>
        )}
      </nav>

      {/* Bottom Mode Switcher & Runtime Status */}
      <div className="border-t border-border p-3">
        <p className="mb-1.5 px-1 text-[10px] font-semibold tracking-[0.07em] text-ink-muted uppercase">
          Experience Mode
        </p>
        <div
          role="tablist"
          aria-label="Console mode switch"
          className="grid grid-cols-2 rounded-lg border border-border bg-surface-subtle p-0.5"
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
                ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                : 'text-ink-secondary hover:text-ink-primary'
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
                ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                : 'text-ink-secondary hover:text-ink-primary'
            }`}
          >
            Dev Portal
          </button>
        </div>

        <div className="mt-3 flex items-center justify-between px-1 text-[11px] text-ink-muted">
          <span className="truncate font-mono-tabular">
            {billingMonth ? `Period ${billingMonth}` : 'Live Ledger'}
          </span>
          <span
            data-testid="api-health-indicator"
            className={`font-mono-tabular ${
              health?.status === 'ok' ? 'text-status-healthy' : 'text-ink-muted'
            }`}
          >
            {health?.status === 'ok' ? (health.dbDriver?.toUpperCase() ?? 'API OK') : 'Connecting'}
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
        className="fixed top-3 left-3 z-30 rounded-md border border-border bg-surface p-2 text-ink-primary shadow-sm lg:hidden"
      >
        <Menu className="h-4 w-4" />
      </button>

      {/* Desktop Fixed Rail */}
      <aside className="hidden w-[240px] shrink-0 border-r border-border lg:block">
        <div className="sticky top-0 h-screen">{railContent}</div>
      </aside>

      {/* Mobile Drawer Overlay */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            onClick={onCloseMobile}
            className="fixed inset-0 bg-[#18181B]/30 backdrop-blur-[1px]"
          />
          <aside className="relative z-10 w-[256px] max-w-[82vw] border-r border-border bg-canvas shadow-xl">
            {railContent}
          </aside>
        </div>
      ) : null}
    </>
  );
}
