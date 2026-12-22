import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FinOpsStatusClass,
  IdpStatusSummary,
  OpsCapabilities,
  UserRole,
} from '@agy/shared';
import { getIdpStatus } from '../api/client';
import { EnrolledDevicesPanel } from '../components/EnrolledDevicesPanel';
import { cn } from '../utils/cn';
import { formatIdpProviderLabel } from '../utils/format';
import {
  AccessReviewsPanel,
  ActiveKeysPage,
  AdminApiTokensPanel,
  WorkloadIdentitiesPanel,
} from './ActiveKeysPage';
import { AuditLogsPage } from './AuditLogsPage';
import { IdentityPage } from './IdentityPage';
import { RolesPermissionsPage } from './RolesPermissionsPage';

export type AccessTab = 'identity' | 'roles' | 'keys' | 'audit';
export type AuditPlane = 'finops' | 'tools' | 'soc' | 'alerts' | 'admin';
export type KeysSubView =
  | 'devices'
  | 'keys'
  | 'workloads'
  | 'admin_tokens'
  | 'access_reviews';

const ACCESS_TAB_TITLES: Record<AccessTab, string> = {
  identity: 'Identity & SSO',
  roles: 'Roles & Permissions',
  keys: 'Devices & Keys',
  audit: 'Audit & Traces',
};

function resolveDefaultKeysSubView(
  capabilities?: OpsCapabilities | null,
  userRole?: UserRole | null,
): KeysSubView {
  if (userRole === 'security_auditor') {
    return 'access_reviews';
  }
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
  onTabChange?: (tab: AccessTab) => void;
  initialAuditPlane?: AuditPlane;
  onAuditPlaneChange?: (plane: AuditPlane) => void;
  initialAuditStatusClass?: '' | FinOpsStatusClass;
  initialKeysView?: KeysSubView;
  onKeysViewChange?: (view: 'devices' | 'keys') => void;
  capabilities?: OpsCapabilities | null;
  userRole?: UserRole | null;
  canViewIdentity: boolean;
  onOpenPeople?: () => void;
  onOpenPeopleWithRole?: (role?: UserRole) => void;
  onOpenOnboarding?: () => void;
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
  onTabChange,
  initialAuditPlane = 'finops',
  onAuditPlaneChange,
  initialAuditStatusClass = '',
  initialKeysView,
  onKeysViewChange,
  capabilities,
  userRole = null,
  canViewIdentity,
  onOpenPeople,
  onOpenPeopleWithRole,
  onOpenOnboarding,
}: AccessWorkspaceProps) {
  const canViewRoles = userRole !== 'developer';
  const canViewKeys =
    !userRole ||
    userRole === 'org_admin' ||
    userRole === 'bu_admin' ||
    userRole === 'team_manager' ||
    userRole === 'security_auditor';
  const canManageWorkloads = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canManageAdminTokens = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canViewAccessReviews =
    !userRole ||
    userRole === 'org_admin' ||
    userRole === 'bu_admin' ||
    userRole === 'security_auditor';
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
  const userSelectedKeysSubViewRef = useRef(Boolean(initialKeysView));
  const prevInitialKeysViewRef = useRef<KeysSubView | undefined>(initialKeysView);
  const [keysSubView, setKeysSubView] = useState<KeysSubView>(
    () => initialKeysView ?? resolveDefaultKeysSubView(capabilities, userRole),
  );
  const [idpStatus, setIdpStatus] = useState<IdpStatusSummary | null>(null);
  const [openWizardNonce, setOpenWizardNonce] = useState(0);

  const selectTab = useCallback(
    (next: AccessTab) => {
      const valid = resolveValidTab(next);
      setActiveTab(valid);
      onTabChange?.(valid);
    },
    [resolveValidTab, onTabChange],
  );

  useEffect(() => {
    setActiveTab(resolveValidTab(initialTab));
  }, [initialTab, resolveValidTab]);

  useEffect(() => {
    const prev = prevInitialKeysViewRef.current;
    prevInitialKeysViewRef.current = initialKeysView;

    if (initialKeysView) {
      userSelectedKeysSubViewRef.current = true;
      setKeysSubView(initialKeysView);
    } else if (prev !== undefined) {
      userSelectedKeysSubViewRef.current = false;
      setKeysSubView(resolveDefaultKeysSubView(capabilities, userRole));
    } else if (!userSelectedKeysSubViewRef.current) {
      setKeysSubView(resolveDefaultKeysSubView(capabilities, userRole));
    }
  }, [initialKeysView, capabilities, userRole]);

  function selectKeysSubView(next: KeysSubView) {
    userSelectedKeysSubViewRef.current = true;
    setKeysSubView(next);
    if (next === 'devices' || next === 'keys') {
      onKeysViewChange?.(next);
    }
  }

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
    selectTab('identity');
    if (idpStatus?.overallStatus === 'not_configured') {
      setOpenWizardNonce((n) => n + 1);
    }
  }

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
      <header className="flex flex-wrap items-end justify-between gap-3 border-b border-line pb-4">
        <div className="min-w-0">
          <p className="text-[11.5px] font-medium text-muted">
            Access <span aria-hidden="true" className="mx-1 text-line-strong">/</span>
          </p>
          <h1 className="mt-0.5 text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink">
            {ACCESS_TAB_TITLES[activeTab]}
          </h1>
        </div>

        {/* Calm IdP Status Pill visible across Access sub-pages */}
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
      </header>

      {activeTab === 'identity' && canViewIdentity ? (
        <IdentityPage
          onOpenPeople={onOpenPeople}
          userRole={userRole}
          capabilities={capabilities}
          onIdpStatusChange={handleIdpStatusChange}
          openWizardNonce={openWizardNonce}
          onOpenOnboarding={onOpenOnboarding}
        />
      ) : activeTab === 'roles' && canViewRoles ? (
        <RolesPermissionsPage
          userRole={userRole}
          canManageIdentity={canManageIdentity}
          onOpenPeopleWithRole={onOpenPeople || onOpenPeopleWithRole ? handleOpenPeopleWithRole : undefined}
          onOpenIdentity={canViewIdentity ? () => selectTab('identity') : undefined}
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
                onClick={() => selectKeysSubView('devices')}
                className={cn(
                  'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                  keysSubView === 'devices'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Enrolled Devices
              </button>
              <button
                type="button"
                id="keys-subview-keys"
                data-testid="keys-subview-keys"
                role="tab"
                aria-selected={keysSubView === 'keys'}
                onClick={() => selectKeysSubView('keys')}
                className={cn(
                  'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                  keysSubView === 'keys'
                    ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                    : 'text-mid hover:text-ink',
                )}
              >
                Virtual Keys
              </button>
              {canManageWorkloads ? (
                <button
                  type="button"
                  id="keys-subview-workloads"
                  data-testid="keys-subview-workloads"
                  role="tab"
                  aria-selected={keysSubView === 'workloads'}
                  onClick={() => selectKeysSubView('workloads')}
                  className={cn(
                    'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                    keysSubView === 'workloads'
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Workload Identities
                </button>
              ) : null}
              {canManageAdminTokens ? (
                <button
                  type="button"
                  id="keys-subview-admin-tokens"
                  data-testid="keys-subview-admin-tokens"
                  role="tab"
                  aria-selected={keysSubView === 'admin_tokens'}
                  onClick={() => selectKeysSubView('admin_tokens')}
                  className={cn(
                    'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                    keysSubView === 'admin_tokens'
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Admin API Tokens
                </button>
              ) : null}
              {canViewAccessReviews ? (
                <button
                  type="button"
                  id="keys-subview-access-reviews"
                  data-testid="keys-subview-access-reviews"
                  role="tab"
                  aria-selected={keysSubView === 'access_reviews'}
                  onClick={() => selectKeysSubView('access_reviews')}
                  className={cn(
                    'shrink-0 rounded-md px-3 py-1 font-medium whitespace-nowrap transition-colors',
                    keysSubView === 'access_reviews'
                      ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  Access Reviews
                </button>
              ) : null}
            </div>
            <p className="text-xs text-muted">
              {keysSubView === 'devices'
                ? 'Hardware-bound RFC 9449 DPoP devices enrolled via agy-connect or ThaID handoff.'
                : keysSubView === 'workloads' && canManageWorkloads
                  ? 'Workload Identities (CI/CD) — keyless OIDC Workload Identity Federation service accounts with CIDR and monthly spend caps.'
                  : keysSubView === 'admin_tokens' && canManageAdminTokens
                    ? 'Scoped programmatic Admin API tokens (pat_agy_*) for Terraform, CI pipelines, and FinOps automation.'
                    : keysSubView === 'access_reviews' && canViewAccessReviews
                      ? 'Quarterly access certification campaigns to certify, demote, or revoke active user access for SOC 2 & ISO 27001 audits.'
                      : 'Legacy Phase 1 static virtual keys and Phase 2 loopback ephemeral keys.'}
            </p>
          </div>

          {keysSubView === 'devices' ? (
            <EnrolledDevicesPanel mode="admin" userRole={userRole} />
          ) : keysSubView === 'workloads' && canManageWorkloads ? (
            <WorkloadIdentitiesPanel userRole={userRole} />
          ) : keysSubView === 'admin_tokens' && canManageAdminTokens ? (
            <AdminApiTokensPanel userRole={userRole} />
          ) : keysSubView === 'access_reviews' && canViewAccessReviews ? (
            <AccessReviewsPanel userRole={userRole} />
          ) : (
            <ActiveKeysPage />
          )}
        </div>
      ) : (
        <AuditLogsPage
          capabilities={capabilities}
          userRole={userRole}
          initialPlane={initialAuditPlane}
          onPlaneChange={onAuditPlaneChange}
          initialStatusClass={initialAuditStatusClass}
        />
      )}
    </div>
  );
}
