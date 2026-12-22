import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AuthPosture,
  IdpProvider,
  RolePermissionMatrixEntry,
  RolesMatrixResponse,
  UserRole,
} from '@agy/shared';
import { RefreshCw } from 'lucide-react';
import { getRolesMatrix } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatIdpProviderLabel, formatRoleLabel, pluralize } from '../../utils/format';
import { StatusTag } from '../StatusTag';
import { LoadError, Section, Skeleton, linkClass } from '../ui/Page';

type CellLevel = 'full' | 'scoped' | 'readonly' | 'none';

interface MatrixCellSpec {
  level: CellLevel;
  label: string;
}

interface CapabilityRowSpec {
  id: string;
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

const PLAIN_ROLE_SUMMARIES: Record<UserRole, string> = {
  org_admin:
    'Manages the whole organization: business units, teams, budgets, models, guardrails, sign-in sources, and all audit logs.',
  bu_admin:
    'Manages teams, people, caps, budget requests, and audit logs within their own business unit. Views models, settings, and sign-in read-only.',
  team_manager:
    'Views team spend, edits member caps (except their own), approves team budget requests, and manages team devices and keys.',
  finops_viewer:
    'Views organization-wide spend, savings, chargeback, request metadata, and system health. Cannot change settings or view prompt contents.',
  security_auditor:
    'Views security findings (with case review), request metadata, admin changes, roles, and system health across the organization. Cannot change budgets or access.',
  developer:
    'Views personal usage, manages own workstations and personal keys, browses available models, and requests more budget.',
};

const PLAIN_ROLE_SCOPES: Record<UserRole, string> = {
  org_admin: 'Whole organization',
  bu_admin: 'Own business unit',
  team_manager: 'Own team',
  finops_viewer: 'Whole organization (read-only)',
  security_auditor: 'Whole organization (audit)',
  developer: 'Own account',
};

const PLAIN_SOD_RULES: Record<string, { title: string; description: string }> = {
  no_self_cap_editing: {
    title: 'No editing your own cap',
    description:
      'Unit admins cannot edit their own business unit cap or personal cap. Team managers cannot edit their own team cap or personal cap.',
  },
  no_self_approval_or_emergency_topup: {
    title: 'No approving your own budget request',
    description:
      'No one can approve their own budget request, and unit admins cannot grant emergency budget to their own business unit or personal account.',
  },
  last_org_admin_protection: {
    title: 'Last organization admin cannot be removed',
    description:
      'The final active organization admin cannot be demoted, suspended, or offboarded, preventing accidental lockout.',
  },
  anti_escalation_and_bu_boundary: {
    title: 'Unit boundary protection',
    description:
      'Unit admins cannot create, edit, reset passwords for, or offboard organization admins or anyone outside their own business unit.',
  },
  security_auditor_read_only_separation: {
    title: 'Security auditor read-only separation',
    description:
      'Security auditors can inspect security findings, update case status, and read request and admin audit logs across the organization, but cannot change budgets, people, models, sign-in settings, keys, devices, or budget decisions.',
  },
};

function sanitizePlainText(text: string): string {
  return text
    .replace(/\bPlane\s+[ABC]\b/gi, '')
    .replace(/\bSOC\s+Prompt\s+Audit\b/gi, 'security findings')
    .replace(/\bSOC\b/g, 'security')
    .replace(/\bBU\s+Admins?\b/g, 'Unit admins')
    .replace(/\bBU\b/g, 'unit')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isStandaloneProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

function formatAuthPostureText(posture: AuthPosture): string {
  switch (posture) {
    case 'idp_enforced':
      return 'Single sign-in only';
    case 'hybrid':
      return 'Single sign-in and local passwords';
    case 'standalone_local':
    default:
      return 'Local accounts';
  }
}

const CAPABILITY_ROWS: CapabilityRowSpec[] = [
  {
    id: 'finops_costs',
    label: 'Costs, savings, and chargeback',
    description: 'Spend summaries, cost breakdowns, savings opportunities, and monthly statements.',
    resolve: (e) => {
      if (!e.canViewOrgAndFinops) return { level: 'none', label: 'No access' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'finops_viewer' || e.role === 'security_auditor') {
        return { level: 'readonly', label: 'Read-only' };
      }
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'org_structure',
    label: 'Organization and business units',
    description: 'Create or edit the organization ceiling, business units, and cost centers.',
    resolve: (e) =>
      e.canManageOrgAndBus
        ? { level: 'full', label: 'Full' }
        : { level: 'none', label: 'No access' },
  },
  {
    id: 'team_management',
    label: 'Teams and team budgets',
    description: 'Create teams, assign managers, and set monthly team caps.',
    resolve: (e) => {
      if (!e.canManageTeams) return { level: 'none', label: 'No access' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All' }
        : { level: 'scoped', label: 'Own unit' };
    },
  },
  {
    id: 'people_passwords',
    label: 'People directory and accounts',
    description: 'Add people, assign roles and teams, set local passwords, and suspend or offboard accounts.',
    resolve: (e) => {
      if (!e.canManageUsers) return { level: 'none', label: 'No access' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All people' }
        : { level: 'scoped', label: 'Own unit' };
    },
  },
  {
    id: 'member_caps',
    label: 'Personal budget caps',
    description: 'Edit monthly and daily spending limits for other people.',
    resolve: (e) => {
      if (!e.canEditMemberCaps) return { level: 'none', label: 'No access' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'budget_requests',
    label: 'Budget requests and emergency grants',
    description: 'Approve requests for more budget and issue temporary increases.',
    resolve: (e) => {
      if (e.canApproveTopUps && e.canIssueEmergencyTopUp) {
        return e.role === 'org_admin'
          ? { level: 'full', label: 'Full' }
          : { level: 'scoped', label: 'Own unit' };
      }
      if (e.canApproveTopUps) {
        return { level: 'scoped', label: 'Approve team' };
      }
      return { level: 'none', label: 'No access' };
    },
  },
  {
    id: 'models_vault',
    label: 'Models and provider keys',
    description: 'Add models, edit token prices, and manage external provider credentials.',
    resolve: (e) => {
      if (e.canManageModelsAndVault) return { level: 'full', label: 'Manage' };
      if (e.canViewModels) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'No access' };
    },
  },
  {
    id: 'test_and_health',
    label: 'Model testing and system health',
    description: 'Send test prompts through the gateway and inspect infrastructure health.',
    resolve: (e) => {
      if (e.canUseGatewaySimulator && e.canViewSystemHealth) {
        return { level: 'full', label: 'Test and health' };
      }
      if (e.canUseGatewaySimulator) return { level: 'scoped', label: 'Test only' };
      if (e.canViewSystemHealth) return { level: 'readonly', label: 'Health only' };
      return { level: 'none', label: 'No access' };
    },
  },
  {
    id: 'settings_guardrails',
    label: 'Guardrails and settings',
    description: 'Configure Model Armor, alert channels, display currency, and installer settings.',
    resolve: (e) => {
      if (e.canManageSettingsAndGuardrails) return { level: 'full', label: 'Manage' };
      if (e.canViewSettingsReadOnly) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'No access' };
    },
  },
  {
    id: 'identity_sync',
    label: 'Sign-in sources and directory sync',
    description: 'Connect identity providers, manage group rules, and control offboarding.',
    resolve: (e) => {
      if (e.canManageIdentityAndSync) return { level: 'full', label: 'Manage' };
      if (e.canViewIdentityReadOnly) return { level: 'readonly', label: 'Read-only' };
      return { level: 'none', label: 'No access' };
    },
  },
  {
    id: 'devices_keys',
    label: 'Devices and static keys',
    description: 'Inspect and revoke enrolled workstations and static keys.',
    resolve: (e) => {
      if (!e.canManageDevicesAndKeys) return { level: 'none', label: 'No access' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'audit_log',
    label: 'Audit log',
    description: 'Inspect request metadata, redacted security findings, and administrative changes.',
    resolve: (e) => {
      if (e.canViewFinopsAndToolAudit && e.canViewSocPromptAudit && e.canViewAdminAudit) {
        if (e.role === 'org_admin') return { level: 'full', label: 'All logs' };
        if (e.role === 'security_auditor') return { level: 'full', label: 'All · triage' };
        return { level: 'scoped', label: 'Own unit' };
      }
      if (e.canViewFinopsAndToolAudit) {
        return e.role === 'finops_viewer'
          ? { level: 'readonly', label: 'Requests only' }
          : { level: 'scoped', label: 'Team requests' };
      }
      return { level: 'none', label: 'No access' };
    },
  },
];

function MatrixCellText({ cell }: { cell: MatrixCellSpec }) {
  switch (cell.level) {
    case 'full':
      return <span className="font-medium text-ink">{cell.label}</span>;
    case 'scoped':
      return <span className="font-medium text-plot">{cell.label}</span>;
    case 'readonly':
      return <span className="text-mid">{cell.label}</span>;
    case 'none':
    default:
      return (
        <span className="text-muted" aria-label="No access">
          —
        </span>
      );
  }
}

export function AccessRolesView() {
  const { role: sessionRole, can } = useSession();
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
      setError(err instanceof Error ? err.message : 'Unable to load roles and permissions.');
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
    return (
      <div className="space-y-6" aria-busy="true">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-56 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <LoadError
        what="Roles and permissions"
        detail={error}
        onRetry={() => void loadMatrix(false)}
      />
    );
  }

  if (!data) return null;

  const effectiveCurrentRole = data.currentUserRole ?? sessionRole;
  const isPlatformManaged = data.roleManagementMode === 'platform_managed';
  const hasExternalIdp = !isStandaloneProvider(data.activeProvider);
  const autoOffboardActive = data.autoOffboardEnabled && hasExternalIdp;
  const canOpenPeople = sessionRole !== 'security_auditor';

  return (
    <div className="space-y-8" data-testid="roles-permissions-page">
      {/* Calm posture summary line */}
      <div
        data-testid="roles-posture-strip"
        className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-4"
      >
        <p className="max-w-[74ch] text-body text-mid">
          <span className="font-medium text-ink">{formatAuthPostureText(data.authPosture)}</span>{' '}
          via {formatIdpProviderLabel(data.activeProvider)} ·{' '}
          {isPlatformManaged ? 'Roles managed in this console' : 'Roles assigned by sign-in groups'}{' '}
          ·{' '}
          {autoOffboardActive
            ? `Automatic offboarding every ${data.syncIntervalMinutes} minutes`
            : 'Manual offboarding'}{' '}
          · Showing {data.scopeLabel}.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {canOpenPeople ? (
            <Link
              to={{ page: 'people' }}
              data-testid="btn-roles-open-people"
              className="ledger-btn-secondary h-10 sm:h-9"
            >
              View people
            </Link>
          ) : null}
          {can.canManageIdentityAndSync ? (
            <Link
              to={{ page: 'access' }}
              data-testid="btn-roles-configure-idp"
              className="ledger-btn-secondary h-10 sm:h-9"
            >
              Sign-in settings
            </Link>
          ) : null}
          <button
            type="button"
            data-testid="btn-roles-refresh"
            onClick={() => void loadMatrix(true)}
            disabled={refreshing}
            className="ledger-btn-secondary h-10 sm:h-9"
            aria-label="Refresh roles"
          >
            <RefreshCw
              className={cn('size-3.5 text-muted', refreshing && 'animate-spin')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>

      {/* Role overview table with direct links to /people?role=<roleId> */}
      <Section
        title="Roles"
        hint="Every person holds one role. Permissions are enforced on the server for every request."
      >
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table
              data-testid="roles-summary-table"
              className="w-full min-w-[680px] border-collapse text-left text-body"
            >
              <thead>
                <tr>
                  <th scope="col" className="ledger-th">Role</th>
                  <th scope="col" className="ledger-th">Scope</th>
                  <th scope="col" className="ledger-th">What they can do</th>
                  {!isPlatformManaged ? (
                    <th scope="col" className="ledger-th text-right">Mapped groups</th>
                  ) : null}
                  <th scope="col" className="ledger-th text-right">People</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {orderedRoles.map((entry) => {
                  const isMe = entry.role === effectiveCurrentRole;
                  return (
                    <tr
                      key={entry.role}
                      data-testid={`role-card-${entry.role}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="px-3.5 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-ink">{formatRoleLabel(entry.role)}</span>
                          {isMe ? <StatusTag label="Your role" tone="cobalt" /> : null}
                        </div>
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid whitespace-nowrap">
                        {PLAIN_ROLE_SCOPES[entry.role] ?? sanitizePlainText(entry.scope)}
                      </td>
                      <td className="px-3.5 py-3 text-small text-mid">
                        {PLAIN_ROLE_SUMMARIES[entry.role] ?? sanitizePlainText(entry.summary)}
                      </td>
                      {!isPlatformManaged ? (
                        <td className="px-3.5 py-3 text-right font-mono-tabular text-small text-mid whitespace-nowrap">
                          {entry.mappedGroupCount.toLocaleString('en-US')}
                        </td>
                      ) : null}
                      <td
                        data-testid={`role-count-${entry.role}`}
                        className="px-3.5 py-3 text-right font-mono-tabular whitespace-nowrap"
                      >
                        {canOpenPeople ? (
                          <Link
                            to={{ page: 'people', params: { role: entry.role } }}
                            data-testid={`btn-role-view-users-${entry.role}`}
                            className={linkClass}
                          >
                            {pluralize(entry.activeUserCount, 'person', 'people')}
                          </Link>
                        ) : (
                          <span className="text-ink">
                            {pluralize(entry.activeUserCount, 'person', 'people')}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </Section>

      {/* Permissions matrix table */}
      <Section
        title="Permissions by role"
        hint="Blue indicates access limited to the person's own business unit or team."
        testId="roles-permissions-matrix-card"
      >
        <div className="overflow-hidden rounded-xl border border-line bg-card">
          <div className="overflow-x-auto">
            <table
              data-testid="roles-permissions-table"
              className="w-full min-w-[920px] border-collapse text-left text-body"
            >
              <thead>
                <tr>
                  <th scope="col" className="ledger-th w-[34%]">Area</th>
                  {orderedRoles.map((entry) => {
                    const isMe = entry.role === effectiveCurrentRole;
                    return (
                      <th
                        key={entry.role}
                        scope="col"
                        className={cn(
                          'ledger-th text-center',
                          isMe && 'bg-accent-subtle/60 text-plot',
                        )}
                      >
                        {formatRoleLabel(entry.role)}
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
                    <td className="px-3.5 py-3">
                      <p className="font-medium text-ink">{row.label}</p>
                      <p className="mt-0.5 text-small text-muted">{row.description}</p>
                    </td>
                    {orderedRoles.map((entry) => {
                      const isMe = entry.role === effectiveCurrentRole;
                      const cell = row.resolve(entry);
                      return (
                        <td
                          key={`${row.id}-${entry.role}`}
                          className={cn(
                            'px-3 py-3 text-center text-small whitespace-nowrap',
                            isMe && 'bg-accent-subtle/25',
                          )}
                        >
                          <MatrixCellText cell={cell} />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Section>

      {/* Separation of duties rules in plain scannable prose */}
      <Section
        title="Separation of duties"
        hint="Controls enforced on the server so no single account can bypass approvals or change its own limits."
        testId="roles-sod-card"
      >
        <dl className="divide-y divide-line border-y border-line">
          {data.segregationOfDuties.map((rule) => {
            const plain = PLAIN_SOD_RULES[rule.id];
            return (
              <div
                key={rule.id}
                data-testid={`sod-rule-${rule.id}`}
                className="grid grid-cols-1 gap-1 py-3.5 md:grid-cols-12 md:gap-6"
              >
                <dt className="text-body font-medium text-ink md:col-span-4">
                  {plain?.title ?? sanitizePlainText(rule.title)}
                </dt>
                <dd className="text-body text-mid md:col-span-8">
                  {plain?.description ?? sanitizePlainText(rule.description)}
                </dd>
              </div>
            );
          })}
        </dl>
      </Section>
    </div>
  );
}
