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

export const ROLE_SCOPES: Record<UserRole, string> = {
  org_admin: 'Whole organization',
  bu_admin: 'Own unit',
  team_manager: 'Own team',
  finops_viewer: 'Org · read only',
  security_auditor: 'Org · audit',
  developer: 'Own account',
};

export const SEPARATION_RULES: Record<string, { title: string; description: string }> = {
  no_self_cap_editing: {
    title: 'No self cap edits',
    description:
      'Unit admins cannot edit their own business unit cap or personal cap. Team managers cannot edit their own team cap or personal cap.',
  },
  no_self_approval_or_emergency_topup: {
    title: 'No self approval',
    description:
      'No one can approve their own budget request, and unit admins cannot grant emergency budget to their own business unit or personal account.',
  },
  last_org_admin_protection: {
    title: 'Keep one org admin',
    description:
      'The final active organization admin cannot be demoted, suspended, or offboarded, preventing accidental lockout.',
  },
  anti_escalation_and_bu_boundary: {
    title: 'Unit boundary enforced',
    description:
      'Unit admins cannot create, edit, reset passwords for, or offboard organization admins or anyone outside their own business unit.',
  },
  security_auditor_read_only_separation: {
    title: 'Read-only auditor',
    description:
      'Security auditors can inspect security findings, update case status, and read request and admin audit logs across the organization, but cannot change budgets, people, models, sign-in settings, keys, devices, or budget decisions.',
  },
};

export function plainText(text: string): string {
  return text
    .replace(/\bPlane\s+[ABC]\b/gi, '')
    .replace(/\bSOC\s+Prompt\s+Audit\b/gi, 'security findings')
    .replace(/\bSOC\b/g, 'security')
    .replace(/\bBU\s+Admins?\b/g, 'Unit admins')
    .replace(/\bBU\b/g, 'unit')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function isLocalProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function describeSignIn(posture: AuthPosture): string {
  switch (posture) {
    case 'idp_enforced':
      return 'Single sign-on only';
    case 'hybrid':
      return 'Single sign-on and passwords';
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
        : { level: 'scoped', label: 'Own unit' };
    },
  },
  {
    id: 'people_passwords',
    label: 'People directory and accounts',
    description: 'Add people, assign roles and teams, set local passwords, and suspend or offboard accounts.',
    resolve: (e) => {
      if (!e.canManageUsers) return { level: 'none', label: 'None' };
      return e.role === 'org_admin'
        ? { level: 'full', label: 'All' }
        : { level: 'scoped', label: 'Own unit' };
    },
  },
  {
    id: 'member_caps',
    label: 'Personal budget caps',
    description: 'Edit monthly and daily spending limits for other people.',
    resolve: (e) => {
      if (!e.canEditMemberCaps) return { level: 'none', label: 'None' };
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
          ? { level: 'full', label: 'All' }
          : { level: 'scoped', label: 'Own unit' };
      }
      if (e.canApproveTopUps) {
        return { level: 'scoped', label: 'Own team' };
      }
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'models_vault',
    label: 'Models and provider keys',
    description: 'Add models, edit token prices, and manage external provider credentials.',
    resolve: (e) => {
      if (e.canManageModelsAndVault) return { level: 'full', label: 'All' };
      if (e.canViewModels) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'test_and_health',
    label: 'Model testing and system health',
    description: 'Send test prompts through the gateway and inspect infrastructure health.',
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
    label: 'Sign-in sources and directory sync',
    description: 'Connect identity providers, manage group rules, and control offboarding.',
    resolve: (e) => {
      if (e.canManageIdentityAndSync) return { level: 'full', label: 'All' };
      if (e.canViewIdentityReadOnly) return { level: 'readonly', label: 'Read' };
      return { level: 'none', label: 'None' };
    },
  },
  {
    id: 'devices_keys',
    label: 'Devices and static keys',
    description: 'Inspect and revoke enrolled workstations and static keys.',
    resolve: (e) => {
      if (!e.canManageDevicesAndKeys) return { level: 'none', label: 'None' };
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
        if (e.role === 'org_admin') return { level: 'full', label: 'All' };
        if (e.role === 'security_auditor') return { level: 'full', label: 'All' };
        return { level: 'scoped', label: 'Own unit' };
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
