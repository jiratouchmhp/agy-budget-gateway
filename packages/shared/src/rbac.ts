/**
 * Canonical 6-role RBAC capability matrix and Segregation of Duties (SoD) rules
 * for the Antigravity Enterprise Governance Platform.
 *
 * Single source of truth shared across `@agy/api` (route guards, onboarding,
 * roles matrix endpoint) and `@agy/web` (navigation gating, forms, RBAC matrix UI).
 */

import type { RolePermissionEntry, UserRole } from './types.js';

export interface SegregationOfDutiesRule {
  id: string;
  title: string;
  description: string;
}

export interface RolePermissionMatrixEntry extends RolePermissionEntry {
  role: UserRole;
  label: string;
  scope: string;
  summary: string;
  /** Compatible alias for onboarding UI (`RolePermissionEntry.description`). */
  description: string;

  // Fine-grained governance & console capabilities
  canViewOrgAndFinops: boolean;
  canManageOrgAndBus: boolean;
  canManageTeams: boolean;
  canManageUsers: boolean;
  canEditMemberCaps: boolean;
  canApproveTopUps: boolean;
  canIssueEmergencyTopUp: boolean;
  canManageModelsAndVault: boolean;
  canViewModels: boolean;
  canViewModelEvaluations: boolean;
  canRunModelEvaluations: boolean;
  canUseGatewaySimulator: boolean;
  canViewSystemHealth: boolean;
  /** Canonical alias for `canViewSystemHealth`. */
  canViewHealth: boolean;
  canManageSettingsAndGuardrails: boolean;
  canViewSettingsReadOnly: boolean;
  canManageIdentityAndSync: boolean;
  canViewIdentityReadOnly: boolean;
  canViewRolesMatrix: boolean;
  canManageDevicesAndKeys: boolean;
  canViewFinopsAndToolAudit: boolean;
  canViewSocPromptAudit: boolean;
  /** Canonical alias for `canViewSocPromptAudit`. */
  canViewSocAudit: boolean;
  /** Allows updating SOC case triage status, assignee, resolution notes, and ticket links. */
  canTriageSocAudit: boolean;
  canViewAdminAudit: boolean;

  // Legacy convenience aliases kept strictly accurate for existing consumers
  canApprove: boolean;
  viewSoc: boolean;
  manageModelsAndOps: boolean;
  manageBudgets: boolean;
  developerPortal: boolean;
  canEditOrgStructure: boolean;

  /** Structured permission map compatible with `OnboardingStatusResponse.rolePermissionsMatrix`. */
  permissions: RolePermissionEntry['permissions'];
}

export const ROLE_DESCRIPTIONS: Record<UserRole, string> = {
  org_admin:
    'Full organization administration across business units, teams, budgets, model catalog, provider credentials, guardrails, identity provider sync, and all audit logs.',
  bu_admin:
    'Manages teams, users, budget limits, budget top-up requests, and audit logs within their assigned business unit, with read-only access to models, settings, and identity configuration.',
  team_manager:
    'Views team spend, sets budget limits for other team members, approves team budget top-up requests, manages team devices and keys, and runs model tests.',
  finops_viewer:
    'Organization-wide read-only access to cost analytics, spend reports, and system health. Cannot modify budgets or view prompt content and admin activity logs.',
  security_auditor:
    'Organization-wide audit access across prompt security findings (including case triage), spend and tool logs, admin activity logs, role permissions, and system health. Cannot modify budgets, users, policies, or models.',
  developer:
    'Self-service access to personal spend and usage, API keys and devices, available models, and budget top-up requests.',
};

export const ROLE_PERMISSIONS_MATRIX: RolePermissionMatrixEntry[] = [
  {
    role: 'org_admin',
    label: 'Organization admin',
    scope: 'Entire organization',
    summary: ROLE_DESCRIPTIONS.org_admin,
    description: ROLE_DESCRIPTIONS.org_admin,
    canViewOrgAndFinops: true,
    canManageOrgAndBus: true,
    canManageTeams: true,
    canManageUsers: true,
    canEditMemberCaps: true,
    canApproveTopUps: true,
    canIssueEmergencyTopUp: true,
    canManageModelsAndVault: true,
    canViewModels: true,
    canViewModelEvaluations: true,
    canRunModelEvaluations: true,
    canUseGatewaySimulator: true,
    canViewSystemHealth: true,
    canViewHealth: true,
    canManageSettingsAndGuardrails: true,
    canViewSettingsReadOnly: true,
    canManageIdentityAndSync: true,
    canViewIdentityReadOnly: true,
    canViewRolesMatrix: true,
    canManageDevicesAndKeys: true,
    canViewFinopsAndToolAudit: true,
    canViewSocPromptAudit: true,
    canViewSocAudit: true,
    canTriageSocAudit: true,
    canViewAdminAudit: true,
    canApprove: true,
    viewSoc: true,
    manageModelsAndOps: true,
    manageBudgets: true,
    developerPortal: true,
    canEditOrgStructure: true,
    permissions: {
      viewOverview: true,
      manageHierarchy: true,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: true,
      manageIdentityAndOnboarding: true,
      viewFinopsLogs: true,
      viewSocAuditLogs: true,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'bu_admin',
    label: 'Business unit admin',
    scope: 'Assigned business unit',
    summary: ROLE_DESCRIPTIONS.bu_admin,
    description: ROLE_DESCRIPTIONS.bu_admin,
    canViewOrgAndFinops: true,
    canManageOrgAndBus: false,
    canManageTeams: true,
    canManageUsers: true,
    canEditMemberCaps: true,
    canApproveTopUps: true,
    canIssueEmergencyTopUp: true,
    canManageModelsAndVault: false,
    canViewModels: true,
    canViewModelEvaluations: true,
    canRunModelEvaluations: true,
    canUseGatewaySimulator: true,
    canViewSystemHealth: true,
    canViewHealth: true,
    canManageSettingsAndGuardrails: false,
    canViewSettingsReadOnly: true,
    canManageIdentityAndSync: false,
    canViewIdentityReadOnly: true,
    canViewRolesMatrix: true,
    canManageDevicesAndKeys: true,
    canViewFinopsAndToolAudit: true,
    canViewSocPromptAudit: true,
    canViewSocAudit: true,
    canTriageSocAudit: true,
    canViewAdminAudit: true,
    canApprove: true,
    viewSoc: true,
    manageModelsAndOps: false,
    manageBudgets: true,
    developerPortal: true,
    canEditOrgStructure: false,
    permissions: {
      viewOverview: true,
      manageHierarchy: true,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: true,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'team_manager',
    label: 'Team manager',
    scope: 'Assigned team',
    summary: ROLE_DESCRIPTIONS.team_manager,
    description: ROLE_DESCRIPTIONS.team_manager,
    canViewOrgAndFinops: true,
    canManageOrgAndBus: false,
    canManageTeams: false,
    canManageUsers: false,
    canEditMemberCaps: true,
    canApproveTopUps: true,
    canIssueEmergencyTopUp: false,
    canManageModelsAndVault: false,
    canViewModels: true,
    canViewModelEvaluations: true,
    canRunModelEvaluations: true,
    canUseGatewaySimulator: true,
    canViewSystemHealth: false,
    canViewHealth: false,
    canManageSettingsAndGuardrails: false,
    canViewSettingsReadOnly: false,
    canManageIdentityAndSync: false,
    canViewIdentityReadOnly: false,
    canViewRolesMatrix: true,
    canManageDevicesAndKeys: true,
    canViewFinopsAndToolAudit: true,
    canViewSocPromptAudit: false,
    canViewSocAudit: false,
    canTriageSocAudit: false,
    canViewAdminAudit: false,
    canApprove: true,
    viewSoc: false,
    manageModelsAndOps: false,
    manageBudgets: true,
    developerPortal: true,
    canEditOrgStructure: false,
    permissions: {
      viewOverview: true,
      manageHierarchy: false,
      manageBudgets: true,
      approveTopups: true,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'finops_viewer',
    label: 'FinOps viewer',
    scope: 'Entire organization (read-only)',
    summary: ROLE_DESCRIPTIONS.finops_viewer,
    description: ROLE_DESCRIPTIONS.finops_viewer,
    canViewOrgAndFinops: true,
    canManageOrgAndBus: false,
    canManageTeams: false,
    canManageUsers: false,
    canEditMemberCaps: false,
    canApproveTopUps: false,
    canIssueEmergencyTopUp: false,
    canManageModelsAndVault: false,
    canViewModels: true,
    canViewModelEvaluations: true,
    canRunModelEvaluations: false,
    canUseGatewaySimulator: false,
    canViewSystemHealth: true,
    canViewHealth: true,
    canManageSettingsAndGuardrails: false,
    canViewSettingsReadOnly: false,
    canManageIdentityAndSync: false,
    canViewIdentityReadOnly: false,
    canViewRolesMatrix: true,
    canManageDevicesAndKeys: false,
    canViewFinopsAndToolAudit: true,
    canViewSocPromptAudit: false,
    canViewSocAudit: false,
    canTriageSocAudit: false,
    canViewAdminAudit: false,
    canApprove: false,
    viewSoc: false,
    manageModelsAndOps: false,
    manageBudgets: false,
    developerPortal: true,
    canEditOrgStructure: false,
    permissions: {
      viewOverview: true,
      manageHierarchy: false,
      manageBudgets: false,
      approveTopups: false,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'security_auditor',
    label: 'Security auditor',
    scope: 'Entire organization (audit and case triage)',
    summary: ROLE_DESCRIPTIONS.security_auditor,
    description: ROLE_DESCRIPTIONS.security_auditor,
    canViewOrgAndFinops: true,
    canManageOrgAndBus: false,
    canManageTeams: false,
    canManageUsers: false,
    canEditMemberCaps: false,
    canApproveTopUps: false,
    canIssueEmergencyTopUp: false,
    canManageModelsAndVault: false,
    canViewModels: true,
    canViewModelEvaluations: false,
    canRunModelEvaluations: false,
    // Strictly self-scoped to the auditor's own userId for prompt-protection verification (never impersonates other users).
    canUseGatewaySimulator: true,
    canViewSystemHealth: true,
    canViewHealth: true,
    canManageSettingsAndGuardrails: false,
    canViewSettingsReadOnly: false,
    canManageIdentityAndSync: false,
    canViewIdentityReadOnly: false,
    canViewRolesMatrix: true,
    canManageDevicesAndKeys: false,
    canViewFinopsAndToolAudit: true,
    canViewSocPromptAudit: true,
    canViewSocAudit: true,
    canTriageSocAudit: true,
    canViewAdminAudit: true,
    canApprove: false,
    viewSoc: true,
    manageModelsAndOps: false,
    manageBudgets: false,
    developerPortal: true,
    canEditOrgStructure: false,
    permissions: {
      viewOverview: true,
      manageHierarchy: false,
      manageBudgets: false,
      approveTopups: false,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: true,
      viewSocAuditLogs: true,
      useDeveloperPortal: true,
    },
  },
  {
    role: 'developer',
    label: 'Developer',
    scope: 'Personal account',
    summary: ROLE_DESCRIPTIONS.developer,
    description: ROLE_DESCRIPTIONS.developer,
    canViewOrgAndFinops: false,
    canManageOrgAndBus: false,
    canManageTeams: false,
    canManageUsers: false,
    canEditMemberCaps: false,
    canApproveTopUps: false,
    canIssueEmergencyTopUp: false,
    canManageModelsAndVault: false,
    canViewModels: true,
    canViewModelEvaluations: false,
    canRunModelEvaluations: false,
    canUseGatewaySimulator: false,
    canViewSystemHealth: false,
    canViewHealth: false,
    canManageSettingsAndGuardrails: false,
    canViewSettingsReadOnly: false,
    canManageIdentityAndSync: false,
    canViewIdentityReadOnly: false,
    canViewRolesMatrix: false,
    canManageDevicesAndKeys: false,
    canViewFinopsAndToolAudit: false,
    canViewSocPromptAudit: false,
    canViewSocAudit: false,
    canTriageSocAudit: false,
    canViewAdminAudit: false,
    canApprove: false,
    viewSoc: false,
    manageModelsAndOps: false,
    manageBudgets: false,
    developerPortal: true,
    canEditOrgStructure: false,
    permissions: {
      viewOverview: false,
      manageHierarchy: false,
      manageBudgets: false,
      approveTopups: false,
      manageModelsAndOps: false,
      manageIdentityAndOnboarding: false,
      viewFinopsLogs: false,
      viewSocAuditLogs: false,
      useDeveloperPortal: true,
    },
  },
];

const ROLE_CAPABILITIES_BY_ROLE: Record<UserRole, RolePermissionMatrixEntry> =
  ROLE_PERMISSIONS_MATRIX.reduce(
    (acc, entry) => {
      acc[entry.role] = entry;
      return acc;
    },
    {} as Record<UserRole, RolePermissionMatrixEntry>,
  );

export function getRoleCapabilities(
  role: UserRole | null | undefined,
): RolePermissionMatrixEntry {
  if (role && role in ROLE_CAPABILITIES_BY_ROLE) {
    return ROLE_CAPABILITIES_BY_ROLE[role];
  }
  return ROLE_CAPABILITIES_BY_ROLE.developer;
}

export const SEGREGATION_OF_DUTIES_RULES: Array<{
  id: string;
  title: string;
  description: string;
}> = [
  {
    id: 'no_self_cap_editing',
    title: 'No self-budget editing',
    description:
      'Business unit admins cannot edit their own business unit or personal budget caps; team managers cannot edit their own team or personal budget caps.',
  },
  {
    id: 'no_self_approval_or_emergency_topup',
    title: 'No self-approval or self-granted budget top-ups',
    description:
      'Business unit admins and team managers cannot approve their own budget top-up requests or their own managed budget envelopes, and business unit admins cannot grant emergency budget top-ups to their own business unit or personal account. Organization admins may approve their own requests (audited) unless strict two-admin sign-off is enabled in Budgets policies.',
  },
  {
    id: 'last_org_admin_protection',
    title: 'Last organization admin protection',
    description:
      'The last active organization admin cannot be demoted, suspended, or offboarded, preventing accidental lockout from organization administration.',
  },
  {
    id: 'anti_escalation_and_bu_boundary',
    title: 'Privilege boundary enforcement',
    description:
      'Business unit admins cannot create, edit, reset passwords for, or offboard organization admins or users outside their assigned business unit.',
  },
  {
    id: 'security_auditor_read_only_separation',
    title: 'Security auditor read-only separation',
    description:
      'Security auditors have organization-wide visibility across prompt security findings (with case triage), spend and tool logs, admin activity logs, role permissions, and system health, but cannot modify budgets, users, policies, models, identity provider settings, keys, devices, or budget top-up approvals.',
  },
];
