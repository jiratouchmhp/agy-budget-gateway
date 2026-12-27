import type { AuthPosture, IdpProvider, RolePermissionMatrixEntry, UserRole } from '@agy/shared';

export type PermissionLevel = 'full' | 'scoped' | 'readonly' | 'none';

export interface Permission {
  id: string;
  label: string;
  description: string;
  resolve: (entry: RolePermissionMatrixEntry) => { level: PermissionLevel; label: string };
}

export const ROLE_ORDER: UserRole[] = [
  'org_admin',
  'bu_admin',
  'team_manager',
  'finops_viewer',
  'security_auditor',
  'developer',
];

export const ROLE_SUMMARIES: Record<UserRole, string> = {
  org_admin:
    'Manages the entire organization: business units, teams, budgets, models, guardrails, identity providers, automation, access reviews, and all audit logs.',
  bu_admin:
    'Manages teams, users, spending limits, budget requests, workloads, access reviews, and audit logs within their own business unit. Views models, guardrails, settings, and sign-in read-only.',
  team_manager:
    'Views team spend, savings, and people, edits member spending limits (except their own), approves team budget requests, manages enrolled team devices, and runs the policy simulator.',
  finops_viewer:
    'Views organization-wide spend, savings, adoption, chargeback, models, organization directory, request logs, and system health. Read-only with no prompt contents or admin settings.',
  security_auditor:
    'Organization-wide audit access: triages security findings, runs self-scoped prompt-protection checks, reviews read-only access reviews, cost logs, admin changes, roles, and system health. Strictly read-only on spend anomalies and budgets.',
  developer:
    'Self-service portal only: views personal usage and allowed models inside My usage, connects own editor devices via the extension, and requests budget top-ups.',
};

export const ROLE_SCOPES: Record<UserRole, string> = {
  org_admin: 'Organization',
  bu_admin: 'Own business unit',
  team_manager: 'Own team',
  finops_viewer: 'Organization · read-only',
  security_auditor: 'Organization · audit & triage',
  developer: 'Own account',
};

export const SEPARATION_RULES: Record<string, { title: string; description: string }> = {
  no_self_cap_editing: {
    title: 'No self-limit edits',
    description:
      'Business unit admins cannot edit their own business unit limit or personal limit. Team managers cannot edit their own team limit or personal limit.',
  },
  no_self_approval_or_emergency_topup: {
    title: 'No self-approval',
    description:
      'No user can approve their own budget request, and business unit admins cannot grant budget top-ups to their own business unit or personal account.',
  },
  last_org_admin_protection: {
    title: 'Retain at least one organization admin',
    description:
      'The final active organization administrator cannot be downgraded, suspended, or offboarded, preventing accidental lockout.',
  },
  anti_escalation_and_bu_boundary: {
    title: 'Business unit boundary enforced',
    description:
      'Business unit admins can only assign business unit admin, team manager, or developer roles within their own business unit, and cannot modify organization admins, FinOps viewers, or security auditors.',
  },
  security_auditor_read_only_separation: {
    title: 'Strict security auditor separation',
    description:
      'Security auditors triage prompt security findings and run self-scoped prompt-protection simulations across the organization, while remaining strictly read-only on spend anomalies, budgets, access reviews, users, models, and settings.',
  },
};

export function plainText(text: string): string {
  return text
    .replace(/\bPlane\s+[ABC]\b/gi, '')
    .replace(/\bSOC\s+Prompt\s+Audit\b/gi, 'security findings')
    .replace(/\bSOC\b/g, 'security')
    .replace(/\bBU\s+Admins?\b/gi, 'Business unit admins')
    .replace(/\bBU\b/g, 'business unit')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function isLocalProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function describeSignIn(posture: AuthPosture): string {
  switch (posture) {
    case 'idp_enforced':
      return 'Single sign-on';
    case 'hybrid':
      return 'SSO & passwords';
    case 'standalone_local':
    default:
      return 'Passwords';
  }
}

export const PERMISSIONS: Permission[] = [
  {
    id: 'costs',
    label: 'Costs',
    description: 'Spend overview, per-person breakdown, sessions, request logs, and tool logs.',
    resolve: (e) => {
      if (!e.canViewOrgAndFinops) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'finops_viewer' || e.role === 'security_auditor') {
        return { level: 'readonly', label: 'Read' };
      }
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'savings_chargeback',
    label: 'Savings, adoption & chargeback',
    description: 'Savings opportunities, scenario planner, adoption & ROI, and monthly chargeback close.',
    resolve: (e) => {
      if (!e.canViewOrgAndFinops || e.role === 'security_auditor') {
        return { level: 'none', label: 'None' };
      }
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'finops_viewer') return { level: 'readonly', label: 'Read' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'org_and_people',
    label: 'Organization & people',
    description: 'Business units, teams, cost centers, user accounts, and role assignments.',
    resolve: (e) => {
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Scoped write' };
      if (e.role === 'team_manager' || e.role === 'finops_viewer') {
        return { level: 'readonly', label: 'Read' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'member_caps',
    label: 'Budgets & user spending limits',
    description: 'Budget pools, developer default allowances, and per-user monthly or daily spending limits.',
    resolve: (e) => {
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      if (e.role === 'team_manager') return { level: 'scoped', label: 'Own team' };
      if (e.role === 'finops_viewer') return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'budget_requests',
    label: 'Budget requests & top-ups',
    description: 'Approve budget top-up requests and issue temporary emergency budget increases.',
    resolve: (e) => {
      if (e.canApproveTopUps && e.canIssueEmergencyTopUp) {
        return e.role === 'org_admin'
          ? { level: 'full', label: 'Full' }
          : { level: 'scoped', label: 'Own business unit' };
      }
      if (e.canApproveTopUps) {
        return { level: 'scoped', label: 'Own team' };
      }
      if (e.role === 'finops_viewer') return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'models_routing',
    label: 'Models & routing',
    description: 'Enable models from Model Garden, edit token pricing, and configure fallback routing. Developers see allowed models inside My usage.',
    resolve: (e) => {
      if (e.role === 'org_admin' && e.canManageModelsAndVault) return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin' || e.role === 'team_manager' || e.role === 'finops_viewer') {
        return { level: 'readonly', label: 'Read' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'model_evaluations',
    label: 'Coding model evaluations',
    description: 'Benchmark coding models on cost per solved task, hallucination rate, and blind expert audits from developer logs or starter tasks.',
    resolve: (e) => {
      if (!e.canViewModelEvaluations) return { level: 'none', label: 'None' };
      if (!e.canRunModelEvaluations) return { level: 'readonly', label: 'Read' };
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team (metadata only)' };
    },
  },
  {
    id: 'guardrails_simulator',
    label: 'Guardrails & policy simulator',
    description: 'Model Armor prompt protection, tool & rate limits, and live policy simulations.',
    resolve: (e) => {
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'readonly', label: 'Read' };
      if (e.role === 'team_manager') return { level: 'scoped', label: 'Simulator' };
      if (e.role === 'security_auditor') {
        return { level: 'scoped', label: 'Prompt protection & self-test' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'settings',
    label: 'Settings',
    description: 'Workspace defaults, alert channels, workstation extension policy, and telemetry sources.',
    resolve: (e) => {
      if (e.canManageSettingsAndGuardrails) return { level: 'full', label: 'Full' };
      if (e.canViewSettingsReadOnly) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'identity_sync',
    label: 'Sign-in & directory sync',
    description: 'Connect identity providers, manage group rules, and control automated offboarding.',
    resolve: (e) => {
      if (e.canManageIdentityAndSync) return { level: 'full', label: 'Full' };
      if (e.canViewIdentityReadOnly) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'devices_keys',
    label: 'Enrolled devices',
    description: 'Inspect and revoke enrolled editor devices using short-lived extension tokens.',
    resolve: (e) => {
      if (!e.canManageDevicesAndKeys) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'automation',
    label: 'Automation (Workloads & tokens)',
    description: 'Manage federated CI/CD workload identities and scoped Control Plane API tokens.',
    resolve: (e) => {
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'access_reviews',
    label: 'Access reviews',
    description: 'Launch periodic certification campaigns and certify, downgrade, or revoke user access.',
    resolve: (e) => {
      if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      if (e.role === 'security_auditor') return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'system_health',
    label: 'System health',
    description: 'Inspect gateway availability, latency, request outcomes, and credential health.',
    resolve: (e) =>
      e.canViewSystemHealth
        ? { level: 'readonly', label: 'Read' }
        : { level: 'none', label: 'None' },
  },
  {
    id: 'audit_log',
    label: 'Audit log & security triage',
    description: 'Inspect masked security findings (with case triage), administrative changes, and alert history.',
    resolve: (e) => {
      if (e.canViewSocPromptAudit && e.canViewAdminAudit) {
        if (e.role === 'org_admin') return { level: 'full', label: 'Full' };
        if (e.role === 'security_auditor') return { level: 'scoped', label: 'Triage & audit' };
        return { level: 'scoped', label: 'Own business unit' };
      }
      if (e.canViewFinopsAndToolAudit) {
        return e.role === 'finops_viewer'
          ? { level: 'readonly', label: 'Alerts read' }
          : { level: 'readonly', label: 'Team alerts' };
      }
      return { level: 'none', label: 'None' };
    },
  },
];
