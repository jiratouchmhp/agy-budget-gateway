import { useEffect, useState } from 'react';
import type { FinOpsStatusClass, OpsCapabilities, UserRole } from '@agy/shared';
import { cn } from '../utils/cn';
import { ActiveKeysPage } from './ActiveKeysPage';
import { AuditLogsPage } from './AuditLogsPage';
import { IdentityPage } from './IdentityPage';

export type AccessTab = 'identity' | 'keys' | 'audit';

interface AccessWorkspaceProps {
  initialTab?: AccessTab;
  initialAuditPlane?: 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
  initialAuditStatusClass?: '' | FinOpsStatusClass;
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  canViewIdentity: boolean;
  onOpenPeople?: () => void;
}

export function AccessWorkspace({
  initialTab = 'identity',
  initialAuditPlane = 'finops',
  initialAuditStatusClass = '',
  capabilities,
  userRole = null,
  canViewIdentity,
  onOpenPeople,
}: AccessWorkspaceProps) {
  const canViewKeys =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';

  const resolveValidTab = (tab: AccessTab): AccessTab => {
    if (tab === 'identity' && !canViewIdentity) {
      return canViewKeys ? 'keys' : 'audit';
    }
    if (tab === 'keys' && !canViewKeys) {
      return 'audit';
    }
    return tab;
  };

  const [activeTab, setActiveTab] = useState<AccessTab>(resolveValidTab(initialTab));

  useEffect(() => {
    setActiveTab(resolveValidTab(initialTab));
  }, [initialTab, canViewIdentity, canViewKeys]);

  const showTabBar = canViewIdentity || canViewKeys;

  return (
    <div className="space-y-5" data-testid="access-workspace">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            {showTabBar ? 'Access' : 'Audit'}
          </h1>

          {showTabBar ? (
            <div
              role="tablist"
              aria-label="Access section"
              className="inline-flex rounded-lg bg-well p-0.5 text-[13px]"
            >
              {canViewIdentity ? (
                <button
                  type="button"
                  id="access-tab-identity"
                  role="tab"
                  aria-selected={activeTab === 'identity'}
                  onClick={() => setActiveTab('identity')}
                  className={cn(
                    'rounded-md px-3 py-1 font-medium transition-colors',
                    activeTab === 'identity'
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Identity &amp; SSO
                </button>
              ) : null}
              {canViewKeys ? (
                <button
                  type="button"
                  id="access-tab-keys"
                  data-testid="access-tab-keys"
                  role="tab"
                  aria-selected={activeTab === 'keys'}
                  onClick={() => setActiveTab('keys')}
                  className={cn(
                    'rounded-md px-3 py-1 font-medium transition-colors',
                    activeTab === 'keys'
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Active Keys
                </button>
              ) : null}
              <button
                type="button"
                id="access-tab-audit"
                role="tab"
                aria-selected={activeTab === 'audit'}
                onClick={() => setActiveTab('audit')}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  activeTab === 'audit'
                    ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Audit &amp; Traces
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {activeTab === 'identity' && canViewIdentity ? (
        <IdentityPage onOpenPeople={onOpenPeople} />
      ) : activeTab === 'keys' && canViewKeys ? (
        <ActiveKeysPage />
      ) : (
        <AuditLogsPage
          capabilities={capabilities}
          userRole={userRole}
          initialPlane={initialAuditPlane}
          initialStatusClass={initialAuditStatusClass}
        />
      )}
    </div>
  );
}
