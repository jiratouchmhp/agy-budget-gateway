import React, { useCallback, useEffect, useState } from 'react';
import type { BudgetStatus } from '@agy/shared';
import { AnimatePresence, motion } from 'framer-motion';
import { getHealth, getTopUps, type HealthResponse } from './api/client';
import { Sidebar, type AppMode, type WorkspaceId } from './components/Sidebar';
import { ToastProvider } from './components/ToastProvider';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { DeveloperPortalPage } from './pages/DeveloperPortalPage';
import { HierarchyPage } from './pages/HierarchyPage';
import { IdentityPage } from './pages/IdentityPage';
import { ModelsPage } from './pages/ModelsPage';
import { OpsSettingsPage } from './pages/OpsSettingsPage';
import { OverviewPage } from './pages/OverviewPage';
import { SimulatorPage } from './pages/SimulatorPage';
import { TopUpsPage } from './pages/TopUpsPage';

const WORKSPACE_META: Record<WorkspaceId, { title: string; subtitle: string }> = {
  overview: {
    title: 'FinOps Overview',
    subtitle: 'Executive spend telemetry, 1P vs. 3P model mix, cache savings, and Cloud Billing reconciliation.',
  },
  hierarchy: {
    title: 'Budget Hierarchy',
    subtitle: 'Manage Organizations, Business Units, Teams, and Users with live 70/85/90/100% enforcement policies.',
  },
  simulator: {
    title: 'Live Gateway Simulator',
    subtitle: 'Execute real SSE inference streams through the atomic 5-scope budget engine and Model Armor SDP.',
  },
  models: {
    title: 'Model Catalog & Pricing',
    subtitle: 'Control enabled Vertex AI Model Garden endpoints, micro-USD token rates, and 90% Flash fallback routing.',
  },
  topups: {
    title: 'Top-Up Approvals',
    subtitle: 'Review temporary quota requests or apply immediate Operations emergency overrides.',
  },
  identity: {
    title: 'Identity & Access',
    subtitle: 'Configure Microsoft Entra ID / Google Cloud Identity OIDC, group mapping rules, and instant key revocation.',
  },
  ops: {
    title: 'Operations & Guardrails',
    subtitle: 'Tune Model Armor SDP enforcement, Redis fail-closed breakers, alert webhooks, and live MDM JSON.',
  },
  audit: {
    title: 'Observability & Audit Logs',
    subtitle: 'Split-plane FinOps metadata ledger with OTel trace waterfalls and CMEK-restricted SOC prompt audit.',
  },
};

const VALID_WORKSPACES: WorkspaceId[] = [
  'overview',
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
  const [pendingTopupsCount, setPendingTopupsCount] = useState(0);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

  const refreshChromeMeta = useCallback(async () => {
    const [h, pending] = await Promise.all([
      getHealth().catch(() => null),
      getTopUps({ status: 'pending' }).catch(() => null),
    ]);
    if (h) setHealth(h);
    if (pending) setPendingTopupsCount(pending.length);
  }, []);

  useEffect(() => {
    void refreshChromeMeta();
  }, [refreshChromeMeta]);

  useEffect(() => {
    const title =
      mode === 'portal'
        ? 'Developer Self-Serve Portal — Antigravity'
        : `${WORKSPACE_META[activeWorkspace].title} — Antigravity FinOps`;
    document.title = title;

    const url = new URL(window.location.href);
    url.searchParams.set('mode', mode);
    if (mode === 'admin') {
      url.searchParams.set('tab', activeWorkspace);
      url.searchParams.set('view', activeWorkspace);
    } else {
      url.searchParams.set('tab', 'portal');
      url.searchParams.delete('view');
    }
    window.history.replaceState({}, '', url.toString());
  }, [mode, activeWorkspace]);

  function handleSelectWorkspace(ws: WorkspaceId) {
    if (ws !== 'hierarchy') setHierarchyFilter('all');
    setMode('admin');
    setActiveWorkspace(ws);
  }

  function handleOverviewNavigate(
    ws: 'hierarchy' | 'topups' | 'simulator' | 'audit',
    opts?: { hierarchyStatusFilter?: 'alert' | 'downgraded' | 'blocked' },
  ) {
    if (ws === 'hierarchy' && opts?.hierarchyStatusFilter) {
      setHierarchyFilter(opts.hierarchyStatusFilter);
    }
    setMode('admin');
    setActiveWorkspace(ws);
  }

  const headerMeta =
    mode === 'portal'
      ? {
          title: 'Developer Self-Serve Portal',
          subtitle:
            'Inspect your personal & team quotas, generate expiring Phase 1 virtual keys, or test the Phase 2 loopback OIDC broker.',
        }
      : WORKSPACE_META[activeWorkspace];

  const transitionKey = mode === 'portal' ? 'portal' : activeWorkspace;

  return (
    <ToastProvider>
      <div className="flex min-h-screen bg-canvas text-ink-primary">
        <Sidebar
          mode={mode}
          activeWorkspace={activeWorkspace}
          pendingTopupsCount={pendingTopupsCount}
          health={health}
          billingMonth={new Date().toISOString().slice(0, 7)}
          mobileOpen={mobileOpen}
          onCloseMobile={() => setMobileOpen(false)}
          onOpenMobile={() => setMobileOpen(true)}
          onSelectWorkspace={handleSelectWorkspace}
          onSwitchMode={(nextMode) => setMode(nextMode)}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Clean Editorial Top Header Bar */}
          <header className="sticky top-0 z-20 border-b border-border bg-canvas/95 backdrop-blur-xs">
            <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 px-5 py-3.5 pl-14 lg:px-8">
              <div className="min-w-0">
                <h1 className="truncate text-[19px] font-semibold tracking-tight text-ink-primary">
                  {headerMeta.title}
                </h1>
                <p className="mt-0.5 truncate text-xs text-ink-secondary">{headerMeta.subtitle}</p>
              </div>
              <div className="hidden shrink-0 items-center gap-2 sm:flex">
                <span className="rounded border border-border bg-surface px-2.5 py-1 font-mono-tabular text-[11px] font-medium text-ink-secondary">
                  {mode === 'portal' ? 'SSO SELF-SERVE' : 'OPS CONSOLE'}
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
                  {mode === 'portal' ? (
                    <DeveloperPortalPage />
                  ) : activeWorkspace === 'overview' ? (
                    <OverviewPage
                      onNavigate={handleOverviewNavigate}
                      onPendingTopupsChange={setPendingTopupsCount}
                    />
                  ) : activeWorkspace === 'hierarchy' ? (
                    <HierarchyPage initialStatusFilter={hierarchyFilter} />
                  ) : activeWorkspace === 'simulator' ? (
                    <SimulatorPage
                      onJumpToTopUps={() => {
                        setMode('admin');
                        setActiveWorkspace('topups');
                      }}
                    />
                  ) : activeWorkspace === 'models' ? (
                    <ModelsPage />
                  ) : activeWorkspace === 'topups' ? (
                    <TopUpsPage onPendingCountChange={setPendingTopupsCount} />
                  ) : activeWorkspace === 'identity' ? (
                    <IdentityPage />
                  ) : activeWorkspace === 'ops' ? (
                    <OpsSettingsPage />
                  ) : (
                    <AuditLogsPage />
                  )}
                </motion.div>
              </AnimatePresence>
            </WorkspaceErrorBoundary>
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}

export default App;
