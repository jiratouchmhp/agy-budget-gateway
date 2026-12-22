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
    'Full organization governance: Org/BU/Team structure, budgets, model catalog, vault, guardrails, IdP sync, and SOC/admin audit.',
  bu_admin:
    'Manages teams, users, caps, top-ups, and SOC/admin audit within own Business Unit; read-only models, settings, and IdP.',
  team_manager:
    'Views own team spend, edits member caps (non-self), approves team top-ups, manages devices/keys, and runs gateway simulator.',
  finops_viewer:
    'Organization-wide read-only FinOps analytics, spend ledgers, and system health; no budget edits, prompt bodies, or admin audit.',
  security_auditor:
    'Organization-wide read-only audit access to Plane B SOC Prompt Audit (with case triage), Plane A FinOps/Tool audit, Plane C Admin Audit, RBAC matrix, and system health; strictly no mutating privileges.',
  developer:
    'Self-serve Developer Portal access for personal virtual keys/devices, quota tracking, model catalog viewing, and top-up requests.',
};

export const ROLE_PERMISSIONS_MATRIX: RolePermissionMatrixEntry[] = [
  {
    role: 'org_admin',
    label: 'Org Admin',
    scope: 'Full Organization',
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
    label: 'BU Admin',
    scope: 'Own Business Unit',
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
    label: 'Team Manager',
    scope: 'Own Team',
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
    label: 'FinOps Viewer',
    scope: 'Full Organization (Read-Only)',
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
    label: 'Security Auditor',
    scope: 'Full Organization (Audit Read-Only & SOC Triage)',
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
    scope: 'Own Account',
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
    title: 'No self-cap editing',
    description:
      'BU Admins cannot edit their own Business Unit cap or personal user cap; Team Managers cannot edit their own team cap or personal user cap.',
  },
  {
    id: 'no_self_approval_or_emergency_topup',
    title: 'No self-approval or self-emergency top-up',
    description:
      'No user may approve their own top-up request, and BU Admins cannot issue emergency top-ups to their own Business Unit or personal user account.',
  },
  {
    id: 'last_org_admin_protection',
    title: 'Last Org Admin protection',
    description:
      'The final active Org Admin cannot be demoted, suspended, or offboarded, preventing accidental loss of organization-level administrative access.',
  },
  {
    id: 'anti_escalation_and_bu_boundary',
    title: 'Anti-escalation & Business Unit boundary',
    description:
      'BU Admins cannot create, edit, reset passwords for, or offboard Org Admin users or any users outside their own Business Unit.',
  },
  {
    id: 'security_auditor_read_only_separation',
    title: 'Security Auditor read-only separation',
    description:
      'Security Auditors have organization-wide visibility across Plane B SOC Prompt Audit (with case triage), Plane A FinOps/Tool audit, Plane C Admin Audit, RBAC matrix, and system health, but are strictly prohibited from mutating budgets, users, policies, models, IdP configs, keys, devices, or top-up approvals.',
  },
];
