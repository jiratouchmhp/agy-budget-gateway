import { useEffect, useState } from 'react';
import type { OpsCapabilities, UserRole } from '@agy/shared';
import { cn } from '../utils/cn';
import { ModelsPage } from './ModelsPage';
import { OpsSettingsPage } from './OpsSettingsPage';
import { SimulatorPage } from './SimulatorPage';

export type GatewayTab = 'models' | 'console' | 'ops';

interface GatewayWorkspaceProps {
  initialTab?: GatewayTab;
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  isOrgAdmin?: boolean;
  onboardingCompleted?: boolean;
  operatorEmail?: string | null;
  canViewOps: boolean;
  canUseConsole: boolean;
  onJumpToApprovals: () => void;
  onOpenOnboarding?: () => void;
  onResetOnboarding?: () => Promise<void>;
  onRefreshCapabilities?: () => void;
}

export function GatewayWorkspace({
  initialTab = 'models',
  capabilities,
  userRole = null,
  isOrgAdmin = false,
  onboardingCompleted = true,
  operatorEmail = null,
  canViewOps,
  canUseConsole,
  onJumpToApprovals,
  onOpenOnboarding,
  onResetOnboarding,
  onRefreshCapabilities,
}: GatewayWorkspaceProps) {
  const resolveValidTab = (tab: GatewayTab): GatewayTab => {
    if (tab === 'ops' && !canViewOps) return 'models';
    if (tab === 'console' && !canUseConsole) return 'models';
    return tab;
  };

  const [activeTab, setActiveTab] = useState<GatewayTab>(resolveValidTab(initialTab));

  useEffect(() => {
    setActiveTab(resolveValidTab(initialTab));
  }, [initialTab, canViewOps, canUseConsole]);

  const isLiveGateway = capabilities?.liveGatewayConnected === true;

  return (
    <div className="space-y-5" data-testid="gateway-workspace">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            Gateway
          </h1>

          <div
            role="tablist"
            aria-label="Gateway section"
            className="inline-flex rounded-lg bg-well p-0.5 text-[13px]"
          >
            <button
              type="button"
              id="gateway-tab-models"
              role="tab"
              aria-selected={activeTab === 'models'}
              onClick={() => setActiveTab('models')}
              className={cn(
                'rounded-md px-3 py-1 font-medium transition-colors',
                activeTab === 'models'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                  : 'text-mid hover:text-ink',
              )}
            >
              Models
            </button>
            {canUseConsole ? (
              <button
                type="button"
                id="gateway-tab-console"
                role="tab"
                aria-selected={activeTab === 'console'}
                onClick={() => setActiveTab('console')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'console'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                {isLiveGateway ? 'Test Console' : 'Simulator'}
              </button>
            ) : null}
            {canViewOps ? (
              <button
                type="button"
                id="gateway-tab-ops"
                role="tab"
                aria-selected={activeTab === 'ops'}
                onClick={() => setActiveTab('ops')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'ops'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Guardrails &amp; Settings
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {activeTab === 'models' ? (
        <ModelsPage userRole={userRole} />
      ) : activeTab === 'console' && canUseConsole ? (
        <SimulatorPage capabilities={capabilities} onJumpToTopUps={onJumpToApprovals} />
      ) : activeTab === 'ops' && canViewOps ? (
        <OpsSettingsPage
          capabilities={capabilities}
          isOrgAdmin={isOrgAdmin}
          onboardingCompleted={onboardingCompleted}
          operatorEmail={operatorEmail}
          onOpenOnboarding={onOpenOnboarding}
          onResetOnboarding={onResetOnboarding}
          onRefreshCapabilities={onRefreshCapabilities}
        />
      ) : (
        <ModelsPage userRole={userRole} />
      )}
    </div>
  );
}
