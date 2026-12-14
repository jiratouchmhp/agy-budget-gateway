import { useEffect, useState } from 'react';
import type { OpsCapabilities, UserRole } from '@agy/shared';
import { cn } from '../utils/cn';
import { AuditLogsPage } from './AuditLogsPage';
import { IdentityPage } from './IdentityPage';

export type AccessTab = 'identity' | 'audit';

interface AccessWorkspaceProps {
  initialTab?: AccessTab;
  initialAuditPlane?: 'finops' | 'soc' | 'alerts' | 'admin';
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  canViewIdentity: boolean;
  onOpenPeople?: () => void;
}

export function AccessWorkspace({
  initialTab = 'identity',
  initialAuditPlane = 'finops',
  capabilities,
  userRole = null,
  canViewIdentity,
  onOpenPeople,
}: AccessWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<AccessTab>(
    canViewIdentity ? initialTab : 'audit',
  );

  useEffect(() => {
    setActiveTab(canViewIdentity ? initialTab : 'audit');
  }, [initialTab, canViewIdentity]);

  return (
    <div className="space-y-5" data-testid="access-workspace">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
            {canViewIdentity ? 'Access' : 'Audit'}
          </h1>

          {canViewIdentity ? (
            <div
              role="tablist"
              aria-label="Access section"
              className="inline-flex rounded-lg bg-well p-0.5 text-[13px]"
            >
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
      ) : (
        <AuditLogsPage
          capabilities={capabilities}
          userRole={userRole}
          initialPlane={initialAuditPlane}
        />
      )}
    </div>
  );
}
