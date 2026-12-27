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
    'Manages the entire organization: business units, teams, budgets, models, guardrails, identity providers, and all audit logs.',
  bu_admin:
    'Manages teams, users, spending limits, budget requests, and audit logs within their own business unit. Views models, settings, and SSO read-only.',
  team_manager:
    'Views team spend, edits member spending limits (except their own), approves team budget requests, and manages enrolled team devices.',
  finops_viewer:
    'Views organization-wide spend, savings, chargeback, request metadata, and system health. Cannot change settings or view prompt contents.',
  security_auditor:
    'Views security findings (with case review), request metadata, admin changes, roles, and system health across the organization. Cannot change budgets or access.',
  developer:
    'Views personal usage, connects own editor devices via the extension, browses available models, and requests budget top-ups.',
};

export const ROLE_SCOPES: Record<UserRole, string> = {
  org_admin: 'Organization',
  bu_admin: 'Own business unit',
  team_manager: 'Own team',
  finops_viewer: 'Organization · read-only',
  security_auditor: 'Organization · audit',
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
      'Business unit admins cannot create, edit, reset passwords for, or offboard organization administrators or users outside their own business unit.',
  },
  security_auditor_read_only_separation: {
    title: 'Read-only auditor separation',
    description:
      'Security auditors can inspect security findings, update case status, run prompt-protection simulations, and read request and admin audit logs across the organization, but cannot modify budgets, users, models, SSO settings, devices, or budget decisions.',
  },
};

export function plainText(text: string): string {
  return text
    .replace(/\bPlane\s+[ABC]\b/gi, '')
    .replace(/\bSOC\s+Prompt\s+Audit\b/gi, 'security findings')
    .replace(/\bSOC\b/g, 'security')
    .replace(/\bBU\s+Admins?\b/g, 'Business unit admins')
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
    id: 'finops_costs',
    label: 'Costs, savings, and chargeback',
    description: 'Spend summaries, cost breakdowns, savings opportunities, and monthly statements.',
    resolve: (e) => {
      if (!e.canViewOrgAndFinops) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'finops_viewer' || e.role === 'security_auditor') {
        return { level: 'readonly', label: 'Read' };
      }
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'org_structure',
    label: 'Organization and business units',
    description: 'Create or edit the organization ceiling, business units, and cost centers.',
    resolve: (e) =>
      e.canManageOrgAndBus
        ? { level: 'full', label: 'All' }
        : { level: 'none', label: 'None' },
  },
  {
    id: 'team_management',
    label: 'Teams and team budgets',
    description: 'Create teams, assign managers, and set monthly team caps.',
    resolve: (e) => {
      if (!e.canManageTeams) return { level: 'none', label: 'None' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All' }
        : { level: 'scoped', label: 'Own business unit' };
    },
  },
  {
    id: 'people_passwords',
    label: 'Users and accounts',
    description: 'Add users, assign roles and teams, set local passwords, and suspend or offboard accounts.',
    resolve: (e) => {
      if (!e.canManageUsers) return { level: 'none', label: 'None' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All' }
        : { level: 'scoped', label: 'Own business unit' };
    },
  },
  {
    id: 'member_caps',
    label: 'User spending limits',
    description: 'Edit monthly and daily spending limits for other users.',
    resolve: (e) => {
      if (!e.canEditMemberCaps) return { level: 'none', label: 'None' };
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'budget_requests',
    label: 'Budget requests and top-ups',
    description: 'Approve budget top-up requests and grant temporary budget increases.',
    resolve: (e) => {
      if (e.canApproveTopUps && e.canIssueEmergencyTopUp) {
        return e.role === 'org_admin'
          ? { level: 'full', label: 'All' }
          : { level: 'scoped', label: 'Own business unit' };
      }
      if (e.canApproveTopUps) {
        return { level: 'scoped', label: 'Own team' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'models_vault',
    label: 'Models and routing governance',
    description: 'Enable models from Model Garden, edit token pricing, and configure fallback routing.',
    resolve: (e) => {
      if (e.canManageModelsAndVault) return { level: 'full', label: 'All' };
      if (e.canViewModels) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'test_and_health',
    label: 'Policy simulator and system health',
    description: 'Run policy and prompt-protection simulations and inspect platform health.',
    resolve: (e) => {
      if (e.canUseGatewaySimulator && e.canViewSystemHealth) {
        return { level: 'full', label: 'Both' };
      }
      if (e.canUseGatewaySimulator) return { level: 'scoped', label: 'Tests' };
      if (e.canViewSystemHealth) return { level: 'readonly', label: 'Health' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'settings_guardrails',
    label: 'Guardrails and settings',
    description: 'Configure Model Armor, alert channels, display currency, and installer settings.',
    resolve: (e) => {
      if (e.canManageSettingsAndGuardrails) return { level: 'full', label: 'All' };
      if (e.canViewSettingsReadOnly) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'identity_sync',
    label: 'Identity providers and directory sync',
    description: 'Connect identity providers, manage group rules, and control offboarding.',
    resolve: (e) => {
      if (e.canManageIdentityAndSync) return { level: 'full', label: 'All' };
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
      if (e.role === 'org_admin') return { level: 'full', label: 'All' };
      if (e.role === 'bu_admin') return { level: 'scoped', label: 'Own business unit' };
      return { level: 'scoped', label: 'Own team' };
    },
  },
  {
    id: 'audit_log',
    label: 'Audit log',
    description: 'Inspect request metadata, masked security findings, and administrative changes.',
    resolve: (e) => {
      if (e.canViewFinopsAndToolAudit && e.canViewSocPromptAudit && e.canViewAdminAudit) {
        if (e.role === 'org_admin') return { level: 'full', label: 'All' };
        if (e.role === 'security_auditor') return { level: 'full', label: 'All' };
        return { level: 'scoped', label: 'Own business unit' };
      }
      if (e.canViewFinopsAndToolAudit) {
        return e.role === 'finops_viewer'
          ? { level: 'readonly', label: 'Requests' }
          : { level: 'scoped', label: 'Own team' };
      }
      return { level: 'none', label: 'None' };
    },
  },
];
