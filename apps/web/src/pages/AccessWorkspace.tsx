import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FinOpsStatusClass,
  IdpOverallStatus,
  IdpStatusSummary,
  OpsCapabilities,
  UserRole,
} from '@agy/shared';
import { getIdpStatus } from '../api/client';
import { EnrolledDevicesPanel } from '../components/EnrolledDevicesPanel';
import { cn } from '../utils/cn';
import { formatIdpProviderLabel } from '../utils/format';
import { ActiveKeysPage } from './ActiveKeysPage';
import { AuditLogsPage } from './AuditLogsPage';
import { IdentityPage } from './IdentityPage';
import { RolesPermissionsPage } from './RolesPermissionsPage';

export type AccessTab = 'identity' | 'roles' | 'keys' | 'audit';
type KeysSubView = 'devices' | 'keys';

function resolveDefaultKeysSubView(capabilities?: OpsCapabilities | null): KeysSubView {
  if (
    capabilities?.zeroExposureBrokerEnabled !== false ||
    capabilities?.allowPhase1StaticKeys === false ||
    capabilities?.deploymentProfile === 'government_citizen'
  ) {
    return 'devices';
  }
  return 'keys';
}

function formatHeadlineTooltip(text: string): string {
  return text.replace(
    /\b(\d[\d,]*)\s+([A-Za-z][A-Za-z0-9 -]*?)\(s\)/g,
    (_match, rawCount: string, phrase: string) => {
      const numeric = Number(rawCount.replace(/,/g, ''));
      return `${rawCount} ${phrase}${numeric === 1 ? '' : 's'}`;
    },
  );
}

interface AccessWorkspaceProps {
  initialTab?: AccessTab;
  initialAuditPlane?: 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
  initialAuditStatusClass?: '' | FinOpsStatusClass;
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  canViewIdentity: boolean;
  onOpenPeople?: () => void;
  onOpenPeopleWithRole?: (role?: UserRole) => void;
}

function resolveIdpDotClass(overallStatus: IdpOverallStatus | undefined): string {
  switch (overallStatus) {
    case 'connected':
      return 'bg-positive';
    case 'action_required':
      return 'bg-status-alert';
    case 'not_configured':
    case 'local_mode':
    default:
      return 'bg-muted';
  }
}

function buildIdpPillMeta(status: IdpStatusSummary): {
  label: string;
  dotClass: string;
  pillClass: string;
} {
  const conflicts = status.directorySync.identityConflictCount;
  if (status.overallStatus === 'action_required' || conflicts > 0) {
    return {
      label:
        conflicts > 0
          ? `${conflicts} Conflict${conflicts === 1 ? '' : 's'}`
          : 'Action Required',
      dotClass: 'bg-status-alert',
      pillClass:
        'border-status-alert-border bg-status-alert-bg/55 text-status-alert hover:bg-status-alert-bg/85',
    };
  }
  if (status.overallStatus === 'connected') {
    const label =
      status.enabledSourceCount > 1
        ? `${status.enabledSourceCount} IdPs Connected`
        : `${formatIdpProviderLabel(status.activeProvider)} · Connected`;
    return {
      label,
      dotClass: 'bg-positive',
      pillClass:
        'border-status-healthy-border bg-positive-soft/60 text-ink hover:bg-positive-soft',
    };
  }
  if (status.overallStatus === 'local_mode') {
    return {
      label: 'Local Mode',
      dotClass: 'bg-muted',
      pillClass: 'border-line bg-card text-mid hover:bg-well hover:text-ink',
    };
  }
  return {
    label: 'Set Up IdP',
    dotClass: 'bg-muted',
    pillClass: 'border-line bg-card text-ink hover:border-plot hover:text-plot',
  };
}

export function AccessWorkspace({
  initialTab = 'identity',
  initialAuditPlane = 'finops',
  initialAuditStatusClass = '',
  capabilities,
  userRole = null,
  canViewIdentity,
  onOpenPeople,
  onOpenPeopleWithRole,
}: AccessWorkspaceProps) {
  const canViewRoles = userRole !== 'developer';
  const canViewKeys =
    !userRole || userRole === 'org_admin' || userRole === 'bu_admin' || userRole === 'team_manager';
  const canManageIdentity = !userRole || userRole === 'org_admin';

  const resolveValidTab = useCallback(
    (tab: AccessTab): AccessTab => {
      if (tab === 'identity' && !canViewIdentity) {
        return canViewRoles ? 'roles' : 'audit';
      }
      if (tab === 'roles' && !canViewRoles) {
        return canViewIdentity ? 'identity' : canViewKeys ? 'keys' : 'audit';
      }
      if (tab === 'keys' && !canViewKeys) {
        return canViewRoles ? 'roles' : 'audit';
      }
      return tab;
    },
    [canViewIdentity, canViewRoles, canViewKeys],
  );

  const [activeTab, setActiveTab] = useState<AccessTab>(() => resolveValidTab(initialTab));
  const userSelectedKeysSubViewRef = useRef(false);
  const [keysSubView, setKeysSubView] = useState<KeysSubView>(() =>
    resolveDefaultKeysSubView(capabilities),
  );
  const [idpStatus, setIdpStatus] = useState<IdpStatusSummary | null>(null);
  const [openWizardNonce, setOpenWizardNonce] = useState(0);

  useEffect(() => {
    setActiveTab(resolveValidTab(initialTab));
  }, [initialTab, resolveValidTab]);

  useEffect(() => {
    if (!userSelectedKeysSubViewRef.current && capabilities) {
      setKeysSubView(resolveDefaultKeysSubView(capabilities));
    }
  }, [capabilities]);

  const fetchIdpStatus = useCallback(async () => {
    if (!canViewIdentity) return;
    try {
      const summary = await getIdpStatus();
      setIdpStatus(summary);
    } catch {
      // Keep header clean if transient
    }
  }, [canViewIdentity]);

  useEffect(() => {
    void fetchIdpStatus();
  }, [fetchIdpStatus]);

  const handleIdpStatusChange = useCallback((nextStatus: IdpStatusSummary) => {
    setIdpStatus(nextStatus);
  }, []);

  function handleIdpPillClick() {
    if (!canViewIdentity) return;
    setActiveTab('identity');
    if (idpStatus?.overallStatus === 'not_configured') {
      setOpenWizardNonce((n) => n + 1);
    }
  }

  const showTabBar = canViewIdentity || canViewRoles || canViewKeys;
  const pillMeta = idpStatus ? buildIdpPillMeta(idpStatus) : null;

  const handleOpenPeopleWithRole = useCallback(
    (role?: UserRole) => {
      if (onOpenPeopleWithRole) {
        onOpenPeopleWithRole(role);
      } else {
        onOpenPeople?.();
      }
    },
    [onOpenPeopleWithRole, onOpenPeople],
  );

  return (
    <div className="space-y-5" data-testid="access-workspace">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink">
              {showTabBar ? 'Access' : 'Audit'}
            </h1>
          </div>

          {/* Calm IdP Status Pill visible across all 3 Access tabs */}
          {canViewIdentity && pillMeta ? (
            <button
              type="button"
              id="access-idp-status-pill"
              data-testid="access-idp-status-pill"
              onClick={handleIdpPillClick}
              title={
                idpStatus?.statusHeadline
                  ? formatHeadlineTooltip(idpStatus.statusHeadline)
                  : 'Open Identity & SSO'
              }
              className={cn(
                'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium shadow-2xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                pillMeta.pillClass,
              )}
            >
              <span
                aria-hidden="true"
                className={cn('h-2 w-2 shrink-0 rounded-full', pillMeta.dotClass)}
              />
              <span className="max-w-[240px] truncate">{pillMeta.label}</span>
            </button>
          ) : null}
        </div>

        {showTabBar ? (
          <div className="border-b border-line">
            <div
              role="tablist"
              aria-label="Access section"
              className="-mb-px flex max-w-full items-center gap-5 overflow-x-auto whitespace-nowrap no-scrollbar text-[13px]"
            >
              {canViewIdentity ? (
                <button
                  type="button"
                  id="access-tab-identity"
                  data-testid="access-tab-identity"
                  role="tab"
                  aria-selected={activeTab === 'identity'}
                  onClick={() => setActiveTab('identity')}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-2.5 pt-0.5 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeTab === 'identity'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  {idpStatus ? (
                    <span
                      aria-hidden="true"
                      data-testid="access-tab-identity-dot"
                      className={cn(
                        'h-1.5 w-1.5 shrink-0 rounded-full',
                        resolveIdpDotClass(idpStatus.overallStatus),
                      )}
                    />
                  ) : null}
                  Identity &amp; SSO
                </button>
              ) : null}
              {canViewRoles ? (
                <button
                  type="button"
                  id="access-tab-roles"
                  data-testid="access-tab-roles"
                  role="tab"
                  aria-selected={activeTab === 'roles'}
                  onClick={() => setActiveTab('roles')}
                  className={cn(
                    'shrink-0 border-b-2 pb-2.5 pt-0.5 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeTab === 'roles'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  Roles &amp; Permissions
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
                    'shrink-0 border-b-2 pb-2.5 pt-0.5 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    activeTab === 'keys'
                      ? 'border-plot font-semibold text-plot'
                      : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  Devices &amp; Keys
                </button>
              ) : null}
              <button
                type="button"
                id="access-tab-audit"
                data-testid="access-tab-audit"
                role="tab"
                aria-selected={activeTab === 'audit'}
                onClick={() => setActiveTab('audit')}
                className={cn(
                  'shrink-0 border-b-2 pb-2.5 pt-0.5 font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                  activeTab === 'audit'
                    ? 'border-plot font-semibold text-plot'
                    : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
                )}
              >
                Audit &amp; Traces
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {activeTab === 'identity' && canViewIdentity ? (
        <IdentityPage
          onOpenPeople={onOpenPeople}
          userRole={userRole}
          capabilities={capabilities}
          onIdpStatusChange={handleIdpStatusChange}
          openWizardNonce={openWizardNonce}
        />
      ) : activeTab === 'roles' && canViewRoles ? (
        <RolesPermissionsPage
          userRole={userRole}
          canManageIdentity={canManageIdentity}
          onOpenPeopleWithRole={onOpenPeople || onOpenPeopleWithRole ? handleOpenPeopleWithRole : undefined}
          onOpenIdentity={canViewIdentity ? () => setActiveTab('identity') : undefined}
        />
      ) : activeTab === 'keys' && canViewKeys ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Keys and enrolled devices view"
              className="inline-flex max-w-full overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well p-0.5 text-[12.5px]"
            >
              <button
                type="button"
                id="keys-subview-devices"
                data-testid="keys-subview-devices"
                role="tab"
                aria-selected={keysSubView === 'devices'}
                onClick={() => {
                  userSelectedKeysSubViewRef.current = true;
                  setKeysSubView('devices');
                }}
                className={cn(
                  'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                  keysSubView === 'devices'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Devices (DPoP)
              </button>
              <button
                type="button"
                id="keys-subview-keys"
                data-testid="keys-subview-keys"
                role="tab"
                aria-selected={keysSubView === 'keys'}
                onClick={() => {
                  userSelectedKeysSubViewRef.current = true;
                  setKeysSubView('keys');
                }}
                className={cn(
                  'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                  keysSubView === 'keys'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Virtual Keys
              </button>
            </div>
            <p className="text-xs text-muted">
              {keysSubView === 'devices'
                ? 'Hardware-bound RFC 9449 DPoP devices enrolled via agy-connect or ThaID handoff.'
                : 'Legacy Phase 1 static virtual keys and Phase 2 loopback ephemeral keys.'}
            </p>
          </div>

          {keysSubView === 'devices' ? (
            <EnrolledDevicesPanel mode="admin" userRole={userRole} />
          ) : (
            <ActiveKeysPage />
          )}
        </div>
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
