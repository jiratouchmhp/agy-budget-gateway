import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AuthPosture,
  IdpProvider,
  RolePermissionMatrixEntry,
  RolesMatrixResponse,
  UserRole,
} from '@agy/shared';
import {
  ArrowRight,
  Check,
  Eye,
  Lock,
  Minus,
  RefreshCw,
  Settings2,
  Shield,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { getRolesMatrix } from '../api/client';
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { StatusTag } from '../components/StatusTag';
import { cn } from '../utils/cn';
import { formatIdpProviderLabel, pluralize } from '../utils/format';

export interface RolesPermissionsPageProps {
  userRole?: UserRole | null;
  canManageIdentity?: boolean;
  onOpenPeopleWithRole?: (role?: UserRole) => void;
  onOpenIdentity?: () => void;
}

type CellLevel = 'full' | 'scoped' | 'readonly' | 'none';

interface MatrixCellSpec {
  level: CellLevel;
  label: string;
}

interface CapabilityRowSpec {
  id: string;
  group: string;
  label: string;
  description: string;
  resolve: (entry: RolePermissionMatrixEntry) => MatrixCellSpec;
}

const ROLE_ORDER: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatAuthPostureBadge(posture: AuthPosture): {
  label: string;
  tone: 'neutral' | 'cobalt' | 'healthy';
} {
  switch (posture) {
    case 'idp_enforced':
      return { label: 'IdP Enforced', tone: 'healthy' };
    case 'hybrid':
      return { label: 'Hybrid Transition', tone: 'cobalt' };
    case 'standalone_local':
    default:
      return { label: 'Standalone Local', tone: 'neutral' };
  }
}

const CAPABILITY_ROWS: CapabilityRowSpec[] = [
  {
    id: 'analytics_finops',
    group: 'Analytics & FinOps',
    label: 'Analytics & FinOps Dashboards',
    description: 'Overview KPIs, token & spend attribution, efficiency diagnostics, and chargeback.',
    resolve: (e) => {
      if (!e.canViewOrgAndFinops) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'Full Org' };
      if (e.role === 'finops_viewer' || e.role === 'security_auditor') {
        return { level: 'readonly', label: 'Read-only' };
      }
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own BU' };
      return { level: 'scoped', label: 'Own Team' };
    },
  },
  {
    id: 'org_structure',
    group: 'Org & Budgets',
    label: 'Org & Business Unit Structure',
    description: 'Create or modify Organization ceilings, Business Units, and cost centers.',
    resolve: (e) =>
      e.canManageOrgAndBus
        ? { level: 'full', label: 'Full' }
        : { level: 'none', label: 'None' },
  },
  {
    id: 'team_management',
    group: 'Org & Budgets',
    label: 'Teams & Team Budgets',
    description: 'Create teams, reassign managers, and configure team-level monthly spend limits.',
    resolve: (e) => {
      if (!e.canManageTeams) return { level: 'none', label: 'None' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'Full Org' }
        : { level: 'scoped', label: 'Own BU' };
    },
  },
  {
    id: 'people_passwords',
    group: 'People & Passwords',
    label: 'People Directory & Passwords',
    description: 'Provision users, assign roles/teams, set local passwords, and suspend/offboard accounts.',
    resolve: (e) => {
      if (!e.canManageUsers) return { level: 'none', label: 'None' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All Users' }
        : { level: 'scoped', label: 'Own BU' };
    },
  },
  {
    id: 'member_caps',
    group: 'Org & Budgets',
    label: 'Member Budget Caps',
    description: 'Edit individual monthly/daily USD limits and bulk-apply team cap policies (non-self).',
    resolve: (e) => {
      if (!e.canEditMemberCaps) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All Scopes' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own BU' };
      return { level: 'scoped', label: 'Own Team' };
    },
  },
  {
    id: 'topups_emergency',
    group: 'Top-Ups & Emergency Caps',
    label: 'Top-Up Approvals & Emergency Caps',
    description: 'Decide developer/team top-up requests and grant immediate emergency cap boosts.',
    resolve: (e) => {
      if (e.canApproveTopUps && e.canIssueEmergencyTopUp) {
        return e.role === 'org_admin'
          ? { level: 'full', label: 'Full' }
          : { level: 'scoped', label: 'Own BU' };
      }
      if (e.canApproveTopUps) {
        return { level: 'scoped', label: 'Approve Team' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'models_vault',
    group: 'Models & Vault',
    label: 'Model Catalog & Provider Vault',
    description: 'Onboard Vertex/external models, manage pricing rates, and rotate vault credentials.',
    resolve: (e) => {
      if (e.canManageModelsAndVault) return { level: 'full', label: 'Manage' };
      if (e.canViewModels) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'gateway_health',
    group: 'Gateway & Health',
    label: 'Gateway Simulator & System Health',
    description: 'Execute live budget/Model Armor simulations and inspect dependency health.',
    resolve: (e) => {
      if (e.canUseGatewaySimulator && e.canViewSystemHealth) {
        return { level: 'full', label: 'Sim + Health' };
      }
      if (e.canUseGatewaySimulator) {
        return { level: 'scoped', label: 'Simulator' };
      }
      if (e.canViewSystemHealth) {
        return { level: 'readonly', label: 'Health only' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'settings_guardrails',
    group: 'Settings & Guardrails',
    label: 'Ops Settings, Guardrails & MDM',
    description: 'Configure Model Armor, webhooks, fail-closed policy, display currency, and MDM kits.',
    resolve: (e) => {
      if (e.canManageSettingsAndGuardrails) return { level: 'full', label: 'Manage' };
      if (e.canViewSettingsReadOnly) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'identity_sync',
    group: 'Identity & Sync',
    label: 'Identity Providers, SSO & Auto-Sync',
    description: 'Configure OIDC/Entra/Cloud Identity sources, role mode, and scheduled offboarding.',
    resolve: (e) => {
      if (e.canManageIdentityAndSync) return { level: 'full', label: 'Manage' };
      if (e.canViewIdentityReadOnly) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'devices_keys',
    group: 'Devices & Keys',
    label: 'Enrolled Devices (DPoP) & Virtual Keys',
    description: 'Inspect and revoke hardware-bound workstations and legacy virtual API keys.',
    resolve: (e) => {
      if (!e.canManageDevicesAndKeys) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'Full Org' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own BU' };
      return { level: 'scoped', label: 'Own Team' };
    },
  },
  {
    id: 'audit_planes',
    group: 'Audit Planes',
    label: 'Audit Planes (FinOps · SOC · Admin)',
    description: 'Inspect metadata-only FinOps/tool ledgers, redacted SOC prompt logs (with case triage), and admin audit.',
    resolve: (e) => {
      if (e.canViewFinopsAndToolAudit && e.canViewSocPromptAudit && e.canViewAdminAudit) {
        if (e.role === 'org_admin') return { level: 'full', label: 'All Planes' };
        if (e.role === 'security_auditor') return { level: 'full', label: 'All · SOC Triage' };
        return { level: 'scoped', label: 'Own BU · All' };
      }
      if (e.canViewFinopsAndToolAudit) {
        return e.role === 'finops_viewer'
          ? { level: 'readonly', label: 'FinOps & Tools' }
          : { level: 'scoped', label: 'Team FinOps' };
      }
      return { level: 'none', label: 'None' };
    },
  },
];

function MatrixCellIndicator({ cell }: { cell: MatrixCellSpec }) {
  switch (cell.level) {
    case 'full':
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-status-healthy-border bg-positive-soft px-2 py-0.5 text-[11px] font-medium text-positive">
          <Check className="h-3 w-3 shrink-0" strokeWidth={2.25} aria-hidden="true" />
          <span>{cell.label}</span>
        </span>
      );
    case 'scoped':
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-blue-2 bg-blue-1 px-2 py-0.5 text-[11px] font-medium text-blue-5">
          <Shield className="h-3 w-3 shrink-0" strokeWidth={1.85} aria-hidden="true" />
          <span>{cell.label}</span>
        </span>
      );
    case 'readonly':
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-line bg-well px-2 py-0.5 text-[11px] font-medium text-mid">
          <Eye className="h-3 w-3 shrink-0 text-muted" strokeWidth={1.85} aria-hidden="true" />
          <span>{cell.label}</span>
        </span>
      );
    case 'none':
    default:
      return (
        <span
          aria-label="No access"
          title="No access"
          className="inline-flex h-5 w-5 items-center justify-center text-muted/45"
        >
          <Minus className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
        </span>
      );
  }
}

export function RolesPermissionsPage({
  userRole = null,
  canManageIdentity = false,
  onOpenPeopleWithRole,
  onOpenIdentity,
}: RolesPermissionsPageProps) {
  const [data, setData] = useState<RolesMatrixResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMatrix = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await getRolesMatrix();
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load roles and permissions matrix');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadMatrix(false);
  }, [loadMatrix]);

  const orderedRoles = useMemo(() => {
    if (!data?.roles) return [];
    const byRole = new Map(data.roles.map((r) => [r.role, r]));
    return ROLE_ORDER.map((roleId) => byRole.get(roleId)).filter(
      (r): r is RolesMatrixResponse['roles'][number] => Boolean(r),
    );
  }, [data?.roles]);

  if (loading && !data) {
    return <LoadingLedger rows={6} />;
  }

  if (error && !data) {
    return <ErrorBanner message={error} onRetry={() => void loadMatrix(false)} />;
  }

  if (!data) return null;

  const effectiveCurrentRole = data.currentUserRole ?? userRole;
  const authPostureMeta = formatAuthPostureBadge(data.authPosture);
  const isPlatformManaged = data.roleManagementMode === 'platform_managed';
  const hasExternalIdp = !isStandaloneProvider(data.activeProvider);
  const autoOffboardActive = data.autoOffboardEnabled && hasExternalIdp;

  return (
    <div className="space-y-6" data-testid="roles-permissions-page">
      {/* 1. Top Posture Summary Strip */}
      <section
        data-testid="roles-posture-strip"
        className="preline-card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold tracking-tight text-ink">
                Governance Roles &amp; Access Posture
              </h2>
              <span className="rounded-md border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] font-medium text-mid">
                Scope: {data.scopeLabel}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Server-enforced 6-role RBAC capability model and live user distribution across your visible scope.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="btn-roles-refresh"
              onClick={() => void loadMatrix(true)}
              disabled={refreshing}
              className="ledger-btn-secondary h-8 px-2.5 text-xs"
              aria-label="Refresh roles matrix"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5 text-muted', refreshing && 'animate-spin')}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              Refresh
            </button>

            {onOpenPeopleWithRole ? (
              <button
                type="button"
                id="btn-roles-open-people"
                data-testid="btn-roles-open-people"
                onClick={() => onOpenPeopleWithRole()}
                className="ledger-btn-secondary h-8 px-3 text-xs"
              >
                <Users className="h-3.5 w-3.5 text-mid" strokeWidth={1.75} aria-hidden="true" />
                Open People Directory
              </button>
            ) : null}

            {canManageIdentity && onOpenIdentity ? (
              <button
                type="button"
                id="btn-roles-configure-idp"
                data-testid="btn-roles-configure-idp"
                onClick={onOpenIdentity}
                className="ledger-btn-primary h-8 px-3 text-xs"
              >
                <Settings2 className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                Configure IdP &amp; Auto-Sync
              </button>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 divide-y divide-line bg-paper/65 sm:grid-cols-3 sm:divide-y-0 sm:divide-x">
          {/* Posture 1: Auth Mode */}
          <div className="px-5 py-3.5" data-testid="posture-auth-mode">
            <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
              Authentication Mode
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <StatusTag label={authPostureMeta.label} tone={authPostureMeta.tone} />
              <span className="truncate text-xs text-mid">
                {formatIdpProviderLabel(data.activeProvider)}
              </span>
            </div>
          </div>

          {/* Posture 2: Role Assignment Mode */}
          <div className="px-5 py-3.5" data-testid="posture-role-mode">
            <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
              Role Assignment Mode
            </p>
            <p className="mt-1.5 text-[13px] font-semibold text-ink">
              {isPlatformManaged
                ? 'Platform-Managed Roles · IdP Syncs Users Only'
                : 'IdP Group-Mapped Roles'}
            </p>
          </div>

          {/* Posture 3: Auto-Offboarding */}
          <div className="px-5 py-3.5" data-testid="posture-auto-offboard">
            <p className="text-[11px] font-medium tracking-wider text-muted uppercase">
              Auto-Offboarding
            </p>
            <div className="mt-1.5 flex items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  'h-2 w-2 shrink-0 rounded-full',
                  autoOffboardActive ? 'bg-positive' : 'bg-muted',
                )}
              />
              <span className="font-mono-tabular text-[13px] font-semibold text-ink">
                {autoOffboardActive
                  ? `Active · Every ${data.syncIntervalMinutes}m`
                  : 'Manual'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 2. 6 Live Role Cards */}
      <section aria-label="Role summary cards">
        <div
          data-testid="roles-cards-grid"
          className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          {orderedRoles.map((entry) => {
            const isCurrentUserRole = entry.role === effectiveCurrentRole;
            return (
              <article
                key={entry.role}
                data-testid={`role-card-${entry.role}`}
                className={cn(
                  'preline-card flex flex-col justify-between p-4 transition-colors',
                  isCurrentUserRole && 'border-blue-2 ring-1 ring-plot/15',
                )}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="truncate text-[14px] font-semibold text-ink">
                        {entry.label}
                      </h3>
                      <p className="mt-0.5 text-[11px] font-medium text-muted">
                        {entry.scope}
                      </p>
                    </div>
                    {isCurrentUserRole ? (
                      <StatusTag
                        label="Your Role"
                        tone="cobalt"
                        className="shrink-0"
                      />
                    ) : null}
                  </div>

                  <div className="flex items-baseline gap-1.5">
                    <span
                      data-testid={`role-count-${entry.role}`}
                      className="font-mono-tabular text-[24px] leading-none font-semibold tracking-tight text-ink"
                    >
                      {entry.activeUserCount.toLocaleString('en-US')}
                    </span>
                    <span className="text-xs text-muted">
                      {entry.activeUserCount === 1 ? 'active user' : 'active users'}
                    </span>
                  </div>

                  <p className="text-xs leading-relaxed text-mid">{entry.summary}</p>

                  {!isPlatformManaged ? (
                    <div className="inline-flex items-center gap-1.5 rounded-md border border-line bg-paper px-2 py-1 font-mono-tabular text-[11px] text-mid">
                      <span>{pluralize(entry.mappedGroupCount, 'mapped IdP group')}</span>
                    </div>
                  ) : null}
                </div>

                {onOpenPeopleWithRole ? (
                  <div className="mt-4 border-t border-line pt-3">
                    <button
                      type="button"
                      data-testid={`btn-role-view-users-${entry.role}`}
                      onClick={() => onOpenPeopleWithRole(entry.role)}
                      className="inline-flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium text-plot transition-colors hover:bg-accent-subtle focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                    >
                      <span>View Users</span>
                      <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.85} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      </section>

      {/* 3. Canonical Permissions Matrix Table */}
      <section
        data-testid="roles-permissions-matrix-card"
        className="preline-card overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
            <div>
              <h3 className="text-[14.5px] font-semibold text-ink">
                Canonical Permissions Matrix
              </h3>
              <p className="text-xs text-muted">
                All 12 governance capabilities enforced server-side across Control Plane routes and UI tabs.
              </p>
            </div>
          </div>

          {/* Calm Legend */}
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-mid">
            <span className="inline-flex items-center gap-1">
              <Check className="h-3 w-3 text-positive" strokeWidth={2.25} aria-hidden="true" />
              Full
            </span>
            <span className="inline-flex items-center gap-1">
              <Shield className="h-3 w-3 text-blue-5" strokeWidth={1.85} aria-hidden="true" />
              Scoped
            </span>
            <span className="inline-flex items-center gap-1">
              <Eye className="h-3 w-3 text-muted" strokeWidth={1.85} aria-hidden="true" />
              Read-only
            </span>
            <span className="inline-flex items-center gap-1">
              <Minus className="h-3 w-3 text-muted/60" strokeWidth={1.75} aria-hidden="true" />
              None
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table
            data-testid="roles-permissions-table"
            className="w-full min-w-[1040px] border-collapse text-left text-xs"
          >
            <thead>
              <tr>
                <th className="ledger-th w-[32%]">Capability</th>
                {orderedRoles.map((entry) => {
                  const isMe = entry.role === effectiveCurrentRole;
                  return (
                    <th
                      key={entry.role}
                      className={cn(
                        'ledger-th text-center',
                        isMe && 'bg-accent-subtle/60 text-plot',
                      )}
                    >
                      <div className="flex flex-col items-center gap-0.5">
                        <span className="font-semibold">{entry.label}</span>
                        <span className="text-[10px] font-normal tracking-normal text-muted normal-case">
                          {entry.scope}
                        </span>
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {CAPABILITY_ROWS.map((row) => (
                <tr
                  key={row.id}
                  data-testid={`matrix-row-${row.id}`}
                  className="transition-colors hover:bg-surface-hover"
                >
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">{row.label}</span>
                      <span className="rounded bg-well px-1.5 py-0.5 text-[10px] font-medium text-muted">
                        {row.group}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
                      {row.description}
                    </p>
                  </td>
                  {orderedRoles.map((entry) => {
                    const isMe = entry.role === effectiveCurrentRole;
                    const cell = row.resolve(entry);
                    return (
                      <td
                        key={`${row.id}-${entry.role}`}
                        className={cn(
                          'px-3 py-3 text-center whitespace-nowrap',
                          isMe && 'bg-accent-subtle/25',
                        )}
                      >
                        <MatrixCellIndicator cell={cell} />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 4. Segregation of Duties Card */}
      <section
        data-testid="roles-sod-card"
        className="preline-card overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 border-b border-line px-5 py-4">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
            <div>
              <h3 className="text-[14.5px] font-semibold text-ink">
                Segregation of Duties (SoD) Guardrails
              </h3>
              <p className="text-xs text-muted">
                Non-bypassable server-side controls enforced on every budget, approval, and user mutation.
              </p>
            </div>
          </div>
          <StatusTag label={`${data.segregationOfDuties.length} ENFORCED`} tone="cobalt" mono />
        </div>

        <div className="grid grid-cols-1 gap-3.5 p-5 md:grid-cols-2">
          {data.segregationOfDuties.map((rule) => (
            <div
              key={rule.id}
              data-testid={`sod-rule-${rule.id}`}
              className="flex items-start gap-3 rounded-lg border border-line bg-paper/65 p-3.5"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-blue-2 bg-blue-1 text-blue-5">
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.85} aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <h4 className="text-[13px] font-semibold text-ink">{rule.title}</h4>
                <p className="mt-1 text-xs leading-relaxed text-mid">{rule.description}</p>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
