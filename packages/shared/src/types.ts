/**
 * Canonical domain interfaces for the Antigravity Enterprise Hierarchical Budget
 * & IdP Governance Platform. Shared across Control Plane API (`@agy/api`) and
 * Enterprise Admin Console / Developer Portal (`@agy/web`).
 */

import type {
  BlockCategory,
  FormatBlockReasonInput,
  FormattedBlockReason,
} from './blockReason.js';
import type {
  AllowanceSource,
  EffectiveAllowanceSource,
} from './memberAllowance.js';
import type { EffortLevel } from './modelEffort.js';
import type { RolePermissionMatrixEntry } from './rbac.js';

export type {
  BlockCategory,
  FormatBlockReasonInput,
  FormattedBlockReason,
} from './blockReason.js';

export type {
  AllowanceSource,
  ComputeSafeDailyPaceParams,
  EffectiveAllowanceSource,
  EffectiveMemberAllowance,
  MemberAllowancePolicyLike,
  MemberAllowancePreset,
  MemberAllowanceScopeNames,
  OpsAllowanceDefaultsLike,
  ResolveEffectiveMemberAllowanceParams,
  SafeDailyPaceResult,
  UserAllowancePolicyLike,
} from './memberAllowance.js';
export type { EffortLevel } from './modelEffort.js';

// ---------------------------------------------------------------------------
// Core Enumerations & Primitives
// ---------------------------------------------------------------------------

export type IdpProvider =
  | 'gcp_cloud_identity'
  | 'entra_id'
  | 'generic_oidc'
  | 'saml_sso'
  | 'standalone_local'
  | 'self_serve';

export type AuthMode =
  | 'gcp_identity'
  | 'oidc_sso'
  | 'local_pilot'
  | 'self_serve'
  | 'dev_open';

/** Canonical 4-state enterprise authentication posture for login & admin controls. */
export type AuthPostureMode = 'platform_only' | 'hybrid' | 'idp_only' | 'iap_enforced';

/** Authentication method that established the current user session or API call. */
export type AuthMethod =
  | 'password'
  | 'oidc'
  | 'saml'
  | 'iap'
  | 'partner_sso'
  | 'break_glass'
  | 'pat';

/** External SSO protocol exposed on the dynamic login page. */
export type AuthLoginMethodProtocol = 'oidc' | 'saml' | 'iap';

/** Privacy-preserving Home Realm Discovery routing recommendation. */
export type AuthDiscoverStrategy = 'sso' | 'local' | 'choose';

export type UnmappedUserPolicy = 'deny' | 'jit_default_team';

export type IdpRoleManagementMode = 'platform_managed' | 'idp_group_mapped';

export type IdpSyncMode = 'directory_api_live' | 'jit_claims_only' | 'standalone_local';

export type AccountLinkingPolicy = 'verified_email' | 'strict_per_source';

export type MultiIdpConflictPolicy = 'source_priority' | 'highest_privilege' | 'manual_review';

export type CrossSourceOffboardPolicy = 'primary_authoritative' | 'all_sources_absent';

export type IdpLiveTestStatus = 'passed' | 'warning' | 'failed';

export type IdpLiveTestSeverity = 'critical' | 'warning' | 'info';

export type IdpLiveTestCheckStatus = 'pass' | 'warn' | 'fail' | 'skipped';

export type IdpOverallStatus = 'connected' | 'action_required' | 'not_configured' | 'local_mode';

export type UserIdentityLinkStatus = 'active' | 'unlinked' | 'disabled_in_idp';

export type IdpSyncPlannedActionType =
  | 'create'
  | 'update'
  | 'offboard'
  | 'reactivate'
  | 'skip_admin_suspended'
  | 'link_identity'
  | 'unlink_secondary_identity'
  | 'conflict_flagged';

export type SeedMode = 'bootstrap' | 'demo' | 'none';

export type UserRole =
  | 'developer'
  | 'team_manager'
  | 'bu_admin'
  | 'org_admin'
  | 'finops_viewer'
  | 'security_auditor';

export type UserStatus = 'active' | 'suspended' | 'offboarded';

export type UserStatusSource = 'idp' | 'admin';

export type UserTeamMembershipType = 'primary' | 'secondary';

export type UserTeamMembershipSource = 'manual' | 'idp_group';

export type DeleteImpactScopeType = 'org' | 'bu' | 'team';

export type DisplayCurrency = 'USD' | 'THB' | 'SGD' | 'IDR' | 'JPY' | 'AUD';

export type BulkApplyDailyCapMode = 'keep' | 'set' | 'remove';

export type ScopeType = 'org' | 'bu' | 'team' | 'user';

export type EnforcementScope =
  | 'user_daily'
  | 'user_monthly'
  | 'team_monthly'
  | 'bu_monthly'
  | 'org_monthly';

export type TopUpScopeType = 'user' | 'team' | 'bu';

export type TopUpTargetPeriod = 'daily' | 'monthly';

export type BudgetStatus = 'healthy' | 'alert' | 'downgraded' | 'blocked';

export type BudgetDecision = 'ALLOW' | 'DOWNGRADE' | 'BLOCK';

export type BudgetEnforcementMode = 'enforce' | 'shadow';

export type ModelProvider =
  | 'google'
  | 'anthropic'
  | 'openai'
  | 'xai'
  | 'meta'
  | 'mistral'
  | 'deepseek'
  | 'azure_openai'
  | 'custom_openai'
  | 'qwen'
  | 'aws_bedrock'
  | 'groq'
  | 'together'
  | 'openrouter'
  | 'ai21'
  | 'zai'
  | 'writer'
  | 'moonshot'
  | 'minimax'
  | 'vertex_partner';

export type ModelGardenLaunchStage =
  | 'GA'
  | 'PUBLIC_PREVIEW'
  | 'PRIVATE_PREVIEW'
  | 'EXPERIMENTAL'
  | 'UNKNOWN';

export type ModelGardenPricingSource =
  | 'litellm_live'
  | 'catalog_override'
  | 'fallback_estimate';

export type ModelGardenEnablementStatus =
  | 'ready_1p'
  | 'enabled'
  | 'needs_data_sharing'
  | 'needs_eula'
  | 'needs_partner_service'
  | 'unknown';

export type ModelGardenDataSharingProvider = 'ANTHROPIC';

export type ModelGardenPricingHintsSource = 'gateway_litellm' | 'fallback';

export type EnableModelGardenStepStatus = 'pass' | 'warn' | 'fail' | 'skipped';

export type EnableModelGardenStatus =
  | 'enabled'
  | 'already_enabled'
  | 'console_action_required'
  | 'permission_denied'
  | 'failed';

export type ModelGardenEnablementActionCode =
  | 'VERTEX_DATA_SHARING_REQUIRED'
  | 'VERTEX_EULA_REQUIRED'
  | 'VERTEX_PARTNER_SERVICE_DISABLED'
  | 'VERTEX_MODEL_ACCESS_UNAVAILABLE';

export type ModelTier = 'flash_lite' | 'flash' | 'pro' | 'frontier';

export type ModelDeploymentBackend =
  | 'vertex_model_garden_maas'
  | 'vertex_dedicated_endpoint'
  | 'external_provider_key'
  | 'openai_compatible_custom';

export type ModelWireProtocol = 'genai' | 'openai' | 'anthropic';

export type ModelLifecycleStatus = 'draft' | 'pilot' | 'active' | 'deprecated';

export type ModelEgressBoundary = 'in_perimeter_gcp' | 'external_egress';

export type ModelBillingReconciliation = 'gcp_billing_export' | 'gateway_estimated_only';

export type ModelRouteSyncStatus =
  | 'synced'
  | 'config_yaml'
  | 'drift_missing_in_gateway'
  | 'draft_not_routed'
  | 'offline';

export type ProviderCredentialStorageMode =
  | 'gcp_adc_keyless'
  | 'gcp_secret_manager'
  | 'litellm_encrypted_vault';

export type ProviderCredentialStatus = 'verified' | 'unverified' | 'error' | 'disabled';

export type ModelPreFlightStatus = 'completed' | 'incomplete' | 'failed';

export type ModelLiveTestStatus = 'passed' | 'warning' | 'failed';

export type ModelArmorMode = 'enforce_mask' | 'observe_only' | 'disabled';

export type ModelArmorToolResultPiAction = 'leave_out' | 'stop_call';

/** Maximum local permission preset ceiling supported by Antigravity `admin_settings.json` (`agentControls.permissionPreset`). */
export type LaptopSafetyPermissionPreset = 'request_review' | 'default' | 'turbo';

/** Maximum remote permission preset ceiling supported by Antigravity `admin_settings.json` (`agentControls.remotePermissionPreset`). */
export type LaptopSafetyRemotePermissionPreset = 'request_review' | 'default' | 'auto' | 'turbo';

/** Browser agent JavaScript execution policy supported by Antigravity `admin_settings.json` (`browserControls.javascriptExecutionPolicy`). */
export type LaptopSafetyJsExecutionPolicy = 'disabled' | 'request_review' | 'not_enforced';

export interface LaptopSafetyMcpLocalServer {
  id: string;
  command?: string;
  args?: string[];
}

export interface LaptopSafetyMcpRemoteServer {
  id: string;
  url?: string;
}

export interface LaptopSafetyMcpAllowlist {
  mcpServers?: {
    local_servers?: LaptopSafetyMcpLocalServer[];
    remote_servers?: LaptopSafetyMcpRemoteServer[];
  };
}

export interface LaptopSafetyAgentControls {
  permissionPreset: LaptopSafetyPermissionPreset;
  remotePermissionPreset?: LaptopSafetyRemotePermissionPreset;
}

export interface LaptopSafetyBrowserControls {
  browserEnabled: boolean;
  javascriptExecutionPolicy: LaptopSafetyJsExecutionPolicy;
  /** URL patterns allowed for `/browser` and browser-automation MCP servers. Empty allows all URLs. */
  actuationAllowedUrls: string[];
}

export interface LaptopSafetyMcpControls {
  mcpEnabled: boolean;
  /** Permitted MCP servers when `mcpEnabled` is true. `null` or unset allows all MCP servers. */
  mcpAllowlist?: LaptopSafetyMcpAllowlist | null;
}

export interface LaptopSafetyPluginControls {
  pluginsDisabled: boolean;
  marketplaceDisabled: boolean;
}

/**
 * Stored workstation runtime governance policy matching Antigravity's documented
 * `admin_settings.json` safety sections (requires Antigravity CLI 1.5.30+).
 */
export interface LaptopSafetyPolicy {
  agentControls: LaptopSafetyAgentControls;
  browserControls: LaptopSafetyBrowserControls;
  mcpControls: LaptopSafetyMcpControls;
  pluginControls: LaptopSafetyPluginControls;
}

/** Rendered safety-only subset of Antigravity `admin_settings.json` (omits null/empty optional keys). */
export interface AntigravityAdminSafetySettings {
  agentControls: {
    permissionPreset: LaptopSafetyPermissionPreset;
    remotePermissionPreset?: LaptopSafetyRemotePermissionPreset;
  };
  browserControls: {
    browserEnabled: boolean;
    javascriptExecutionPolicy: LaptopSafetyJsExecutionPolicy;
    actuationAllowedUrls: string[];
  };
  mcpControls: {
    mcpEnabled: boolean;
    mcpAllowlist?: LaptopSafetyMcpAllowlist;
  };
  pluginControls: {
    pluginsDisabled: boolean;
    marketplaceDisabled: boolean;
  };
}

export type ModelArmorVerdict = 'PASS' | 'MASKED' | 'BLOCKED';

export type ModelArmorInspectionStatus =
  | 'live'
  | 'unconfigured'
  | 'local_dev'
  | 'needs_access';

export type ModelArmorSdpMode = 'inline_mask' | 'inspect_only' | 'disabled';

export type ModelArmorSdpInfoTypesSource = 'dlp_api' | 'observed' | 'none';

export interface ModelArmorRaiFilter {
  category: string;
  threshold: string;
  enabled: boolean;
}

export interface ModelArmorFilterState {
  piAndJailbreak: {
    enabled: boolean;
    confidenceLevel: string | null;
  };
  sdp: {
    mode: ModelArmorSdpMode;
    inspectTemplate: string | null;
    deidentifyTemplate: string | null;
    infoTypes: string[];
    infoTypesSource: ModelArmorSdpInfoTypesSource;
  };
  raiFilters: ModelArmorRaiFilter[];
  maliciousUris: {
    enabled: boolean;
    regionSupported: boolean;
  };
  csam: {
    enabled: boolean;
  };
}

export interface ModelArmorTemplateOption {
  templateId: string;
  location: string;
  resourceName?: string;
  displayName?: string;
  updatedAt?: string | null;
}

export interface ModelArmorTemplateInspectionResponse extends ModelArmorFilterState {
  modelArmorMode?: ModelArmorMode;
  status: ModelArmorInspectionStatus;
  templateId: string | null;
  location: string | null;
  latencyMs: number | null;
  checkedAt: string;
  availableTemplates?: ModelArmorTemplateOption[];
  note?: string;
}

export type TopUpStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export type DeploymentProfile = 'enterprise' | 'government_citizen';

export type PrimaryDistributionChannel =
  | 'ide_extension'
  | 'desktop_installer'
  | 'browser_workspace'
  | 'pipe_to_shell';

export type AuthPhase =
  | 'phase1_portal'
  | 'phase2_broker'
  | 'mtls_cert'
  | 'citizen_dpop'
  | 'eval_runner';

export type PortalAuthSource = 'iap' | 'oidc' | 'session' | 'none';

export type ReconciliationStatus =
  | 'RECONCILED'
  | 'PENDING_BILLING_EXPORT'
  | 'MISSING_BILLING_DATA'
  | 'RATE_DRIFT_REVIEW'
  | 'NOT_CONFIGURED'
  | 'QUERY_FAILED';

export type TraceSpanStatus = 'ok' | 'warning' | 'error';

export type AlertActionTaken = 'NOTIFY' | 'DOWNGRADE' | 'BLOCK';

export type ExecutionMode = 'live_gateway' | 'local_dev';

export type TelemetrySourceId = 'all' | 'custom_logs' | 'litellm' | 'antigravity_direct';

export type ConcreteTelemetrySourceId = Exclude<TelemetrySourceId, 'all'>;

export type DirectAuthMethod = 'gateway_key' | 'cloud_identity' | 'wif';

// ---------------------------------------------------------------------------
// (a) Organizational Hierarchy CRUD & Live Tree
// ---------------------------------------------------------------------------

export interface Organization {
  orgId: string;
  name: string;
  costCenter: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BusinessUnit {
  buId: string;
  orgId: string;
  name: string;
  costCenter: string | null;
  buAdminEmail: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Team {
  teamId: string;
  buId: string;
  orgId: string;
  name: string;
  managerEmail: string;
  litellmTeamId: string | null;
  active: boolean;
  expiresAt?: string | null;
  /** Previous business unit ID recorded when this team was moved from another business unit. */
  movedFromBuId?: string | null;
  /** Snapshot name of the previous business unit at the time the team was moved. */
  movedFromBuName?: string | null;
  /** ISO-8601 timestamp when the team was last moved to a different business unit. */
  movedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserTeamMembership {
  membershipId: string;
  userId: string;
  orgId: string;
  buId: string;
  teamId: string;
  teamName?: string;
  buName?: string;
  membershipType: UserTeamMembershipType;
  scopeRole?: UserRole | null;
  source: UserTeamMembershipSource;
  idpMappingId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface User {
  userId: string;
  idpProvider: IdpProvider;
  idpSubject: string;
  email: string;
  displayName: string;
  orgId: string;
  buId: string;
  teamId: string;
  role: UserRole;
  status: UserStatus;
  statusSource?: UserStatusSource;
  offboardedAt?: string | null;
  offboardedReason?: string | null;
  secondaryTeamIds?: string[];
  memberships?: UserTeamMembership[];
  citizenIdHash?: string | null;
  authoritativeSourceId?: string | null;
  identityConflict?: boolean;
  identityConflictDetail?: string | null;
  hasLocalPassword?: boolean;
  mfaEnabled?: boolean;
  mustChangePassword?: boolean;
  sessionVersion?: number;
  lastIdpSyncAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateOrgInput {
  orgId?: string;
  name: string;
  costCenter?: string | null;
  monthlyUsdLimit?: number;
}

export interface UpdateOrgInput {
  name?: string;
  costCenter?: string | null;
  active?: boolean;
}

export interface CreateBUInput {
  buId?: string;
  orgId: string;
  name: string;
  costCenter?: string | null;
  buAdminEmail?: string | null;
  monthlyUsdLimit?: number;
}

export interface UpdateBUInput {
  name?: string;
  costCenter?: string | null;
  buAdminEmail?: string | null;
  active?: boolean;
}

export interface CreateTeamInput {
  teamId?: string;
  orgId: string;
  buId: string;
  name: string;
  managerEmail: string;
  litellmTeamId?: string | null;
  monthlyUsdLimit?: number;
  expiresAt?: string | null;
}

export interface UpdateTeamInput {
  buId?: string;
  name?: string;
  managerEmail?: string;
  litellmTeamId?: string | null;
  active?: boolean;
  expiresAt?: string | null;
}

export interface CreateUserInput {
  email: string;
  displayName: string;
  orgId: string;
  buId: string;
  teamId: string;
  role?: UserRole;
  status?: UserStatus;
  statusSource?: UserStatusSource;
  offboardedReason?: string | null;
  idpProvider?: IdpProvider;
  idpSubject?: string;
  citizenIdHash?: string | null;
  authoritativeSourceId?: string | null;
  identityConflict?: boolean;
  identityConflictDetail?: string | null;
  monthlyUsdLimit?: number;
  dailyUsdLimit?: number | null;
  allowanceSource?: AllowanceSource;
  password?: string;
  mustChangePassword?: boolean;
}

export interface UpdateUserInput {
  displayName?: string;
  buId?: string;
  teamId?: string;
  role?: UserRole;
  status?: UserStatus;
  statusSource?: UserStatusSource;
  offboardedReason?: string | null;
  idpProvider?: IdpProvider;
  idpSubject?: string;
  citizenIdHash?: string | null;
  authoritativeSourceId?: string | null;
  identityConflict?: boolean;
  identityConflictDetail?: string | null;
  mustChangePassword?: boolean;
}

export type {
  AdminSetUserPasswordInput,
  SetUserPasswordInput,
  ChangeOwnPasswordInput,
  AddUserMembershipInput,
  DeleteBuInput,
  DeleteTeamInput,
  BulkAssignUsersInput,
} from './schemas.js';

export interface UserOffboardImpact {
  userId: string;
  email: string;
  displayName: string;
  status: UserStatus;
  activeDevicesCount: number;
  activeKeysCount: number;
  activeAdminTokensCount: number;
  ownedServiceAccountsCount: number;
  ownedServiceAccountNames: string[];
  pendingTopupRequestsCount: number;
  managedTeams: Array<{ teamId: string; name: string }>;
  managedBus: Array<{ buId: string; name: string }>;
  secondaryMembershipCount: number;
  isLastActiveOrgAdmin: boolean;
}

export interface ScopeDeleteImpact {
  scopeType: DeleteImpactScopeType;
  scopeId: string;
  name: string;
  childTeamCount: number;
  userCount: number;
  activeUserCount: number;
  offboardedUserCount: number;
  secondaryMembershipCount: number;
  idpMappingCount: number;
  serviceAccountCount: number;
  pendingTopupCount: number;
  requiresReassignment: boolean;
  isLastProtected: boolean;
  protectedReason?: string | null;
}

export interface BulkAssignUsersResponse {
  dryRun: boolean;
  requestedCount: number;
  updatedCount: number;
  skippedCount: number;
  skippedReasons: Array<{ userId: string; email?: string; reason: string }>;
  targetTeamId?: string | null;
  targetTeamName?: string | null;
  targetBuId?: string | null;
  targetBuName?: string | null;
  targetRole?: UserRole | null;
  targetStatus?: UserStatus | null;
}

export interface DeleteScopeResponse {
  deleted: true;
  scopeType: 'org' | 'bu' | 'team' | 'user';
  scopeId: string;
  reassignedTeams?: number;
  reassignedUsers?: number;
  reassignedMappings?: number;
  reassignedServiceAccounts?: number;
  keysRevoked?: number;
  devicesRevoked?: number;
}

// ---------------------------------------------------------------------------
// (b) Hierarchical Budget Policy CRUD
// ---------------------------------------------------------------------------

export interface TopUpGrant {
  requestId?: string;
  amountUsd: number;
  expiresAt: string;
  /** Whether this grant boosts the daily cap (`'daily'`) or monthly pool/ceiling (`'monthly'`). */
  targetPeriod?: TopUpTargetPeriod | null;
}

export interface BudgetPolicy {
  policyId: string;
  scopeType: ScopeType;
  scopeId: string;
  monthlyUsdLimit: number;
  /** True when this scope explicitly has no monthly cap (distinct from $0 hard-stop freeze). */
  monthlyUncapped?: boolean;
  dailyUsdLimit: number | null;
  alertPct1: number;
  alertPct2: number;
  downgradePct: number;
  hardStopPct: number;
  downgradeMap: Record<string, string>;
  tempTopupUsd: number;
  tempTopupExpiresAt: string | null;
  /** Per-grant unexpired top-up ledger so short emergency grants expire independently. */
  activeTopupGrants?: TopUpGrant[];
  resetTimezone: string;
  /** Optional LiteLLM OSS native token-per-minute velocity cap (team & user scopes). */
  tpmLimit?: number | null;
  /** Optional LiteLLM OSS native requests-per-minute velocity cap (team & user scopes). */
  rpmLimit?: number | null;
  /** Optional LiteLLM OSS native concurrent SSE request cap (team & user scopes). */
  maxParallelRequests?: number | null;
  /** Optional model allowlist for this scope (null/empty = inherit all org-enabled models). */
  allowedModelIds?: string[] | null;
  /** Optional MCP server allowlist enforced for this scope (null/empty = inherit all). */
  allowedMcpServers?: string[] | null;
  /** Optional MCP server blocklist enforced for this scope. */
  blockedMcpServers?: string[] | null;
  /** Optional explicit tool name blocklist enforced for this scope. */
  blockedTools?: string[] | null;
  /** Optional maximum estimated tokens allowed for declared tool schemas per request. */
  maxToolSchemaEstTokens?: number | null;
  /** Optional maximum input tokens permitted per single request. */
  maxInputTokensPerRequest?: number | null;
  /** Optional maximum estimated USD cost permitted per single request. */
  maxCostUsdPerRequest?: number | null;
  /** Enforcement mode: `'enforce'` blocks/downgrades live; `'shadow'` observes and logs without blocking. */
  enforcementMode?: BudgetEnforcementMode;
  /** Optional per-developer daily allowance default set on `org`, `bu`, or `team` scopes. */
  defaultMemberDailyUsdLimit?: number | null;
  /** Optional per-developer monthly allowance default set on `org`, `bu`, or `team` scopes. */
  defaultMemberMonthlyUsdLimit?: number | null;
  /** When true on `org`, `bu`, or `team`, inheriting developers have no monthly dollar cap. */
  defaultMemberMonthlyUncapped?: boolean | null;
  /** For `user` policies: `'inherited'` tracks Company -> BU -> Team defaults; `'custom'` keeps explicit caps. */
  allowanceSource?: AllowanceSource;
  updatedBy: string | null;
  updatedAt: string;
}

export interface UpsertBudgetPolicyInput {
  monthlyUsdLimit: number;
  monthlyUncapped?: boolean;
  dailyUsdLimit?: number | null;
  alertPct1?: number;
  alertPct2?: number;
  downgradePct?: number;
  hardStopPct?: number;
  downgradeMap?: Record<string, string>;
  tempTopupUsd?: number;
  tempTopupExpiresAt?: string | null;
  activeTopupGrants?: TopUpGrant[];
  resetTimezone?: string;
  tpmLimit?: number | null;
  rpmLimit?: number | null;
  maxParallelRequests?: number | null;
  allowedModelIds?: string[] | null;
  allowedMcpServers?: string[] | null;
  blockedMcpServers?: string[] | null;
  blockedTools?: string[] | null;
  maxToolSchemaEstTokens?: number | null;
  maxInputTokensPerRequest?: number | null;
  maxCostUsdPerRequest?: number | null;
  enforcementMode?: BudgetEnforcementMode;
  defaultMemberDailyUsdLimit?: number | null;
  defaultMemberMonthlyUsdLimit?: number | null;
  defaultMemberMonthlyUncapped?: boolean | null;
  allowanceSource?: AllowanceSource;
  updatedBy?: string;
}

export type UpdateBudgetPolicyInput = UpsertBudgetPolicyInput;

export interface BulkApplyBudgetInput {
  orgWide?: boolean;
  teamId?: string;
  buId?: string;
  userIds?: string[];
  monthlyUsdLimit?: number;
  monthlyUncapped?: boolean;
  dailyUsdLimit?: number | null;
  dailyCapMode?: BulkApplyDailyCapMode;
  resetToInherited?: boolean;
  dryRun?: boolean;
  alertPct1?: number;
  alertPct2?: number;
  downgradePct?: number;
  hardStopPct?: number;
}

export type BulkApplyCapInput = BulkApplyBudgetInput;

export interface BulkApplyBudgetResponse {
  updatedCount: number;
  syncedRedisCount: number;
  dryRun?: boolean;
  affectedUserCount?: number;
  sampleUserEmails?: string[];
}

export interface DeveloperAllowanceOverrideScope {
  scopeType: 'bu' | 'team';
  scopeId: string;
  scopeName: string;
  parentName?: string;
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number | null;
  monthlyUncapped: boolean;
  activeUserCount: number;
  inheritingUserCount: number;
}

export interface PendingDeveloperAllowanceDefault {
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  resetCustomOverrides: boolean;
  effectiveDate: string;
  updatedBy: string | null;
  setAt: string;
}

export interface DeveloperAllowanceAlreadyOverUser {
  userId: string;
  email: string;
  displayName: string;
  todaySpendUsd: number;
}

export interface DeveloperAllowanceDefaultsResponse {
  orgId: string;
  orgName: string;
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  totalActiveUsers: number;
  inheritingCompanyCount: number;
  inheritingScopeOverrideCount: number;
  customOverrideCount: number;
  scopeOverrides: DeveloperAllowanceOverrideScope[];
  pendingDefault?: PendingDeveloperAllowanceDefault | null;
}

export interface UpdateDeveloperAllowanceDefaultsInput {
  dailyUsdLimit: number | null;
  monthlyUsdLimit: number;
  monthlyUncapped?: boolean;
  dryRun?: boolean;
  resetCustomOverrides?: boolean;
  effectiveMode?: 'immediate' | 'tomorrow';
}

export interface DeveloperAllowanceSampleUser {
  userId: string;
  displayName: string;
  email: string;
  teamName: string;
  currentDailyUsd: number | null;
  currentMonthlyUsd: number;
  nextDailyUsd: number | null;
  nextMonthlyUsd: number;
}

export interface UpdateDeveloperAllowanceDefaultsResponse
  extends DeveloperAllowanceDefaultsResponse {
  dryRun: boolean;
  affectedCount: number;
  preservedCustomCount: number;
  preservedLowerOverrideCount: number;
  sampleUsers?: DeveloperAllowanceSampleUser[];
  alreadyOverNewLimitCount?: number;
  sampleAlreadyOverUsers?: DeveloperAllowanceAlreadyOverUser[];
  scheduledForDate?: string | null;
  undoToken?: string | null;
}

/** Live spend and enforcement state attached to every Org/BU/Team/User tree node. */
export interface ScopeBudgetMetrics {
  policy: BudgetPolicy;
  monthlySpendUsd: number;
  monthlySpendMicroUsd: number;
  inflightUsd: number;
  baseLimitUsd: number;
  activeTopupUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  topupExpiresAt: string | null;
  dailySpendUsd: number;
  dailyLimitUsd: number | null;
  utilizationPct: number;
  dailyUtilizationPct: number | null;
  status: BudgetStatus;
  requestCount: number;
  downgradedCount: number;
  blockedCount: number;
}

export interface UserNode extends Omit<User, 'status'>, ScopeBudgetMetrics {
  /** Account lifecycle state from IdP/Admin (`active` | `suspended` | `offboarded`). */
  userStatus: UserStatus;
  activeKeyCount: number;
  /** Active enrolled broker devices for this user, when populated. */
  activeDeviceCount?: number;
  /** True when the user has at least one active enrolled workstation device. */
  hasActiveWorkstation?: boolean;
  /** Binding ancestor/user scope when a team, BU, or org cap is stricter than the user's own status. */
  limitingScope?: EnforcementScope | null;
  /** Effective status taking all ancestor ceilings (team/BU/org) into account. */
  effectiveStatus?: BudgetStatus;
  /** Count of linked external IdP identities for this canonical user (multi-IdP summary). */
  linkedIdentitiesCount?: number;
  /** Distinct IdP providers linked to this canonical user (multi-IdP summary). */
  linkedProviders?: IdpProvider[];
  /** Human-readable name of the user's authoritative IdP source, if assigned. */
  authoritativeSourceName?: string | null;
}

export interface TeamNode extends Team, ScopeBudgetMetrics {
  userCount: number;
  users: UserNode[];
}

export interface BusinessUnitNode extends BusinessUnit, ScopeBudgetMetrics {
  teamCount: number;
  userCount: number;
  teams: TeamNode[];
}

export interface OrgNode extends Organization, ScopeBudgetMetrics {
  buCount: number;
  teamCount: number;
  userCount: number;
  businessUnits: BusinessUnitNode[];
}

export interface HierarchyTreeTotals {
  totalUsers: number;
  activeUsers: number;
  suspendedUsers: number;
  offboardedUsers: number;
  healthyCount: number;
  alertCount: number;
  downgradedCount: number;
  blockedCount: number;
}

export interface HierarchyTreeResponse {
  billingMonth: string;
  generatedAt: string;
  organizations: OrgNode[];
  totals: HierarchyTreeTotals;
}

// ---------------------------------------------------------------------------
// (c) Model Catalog & Pricing CRUD (Operations Team)
// ---------------------------------------------------------------------------

/** `null` = not known. The gateway can use a shorter answer, see `effectiveModelLimits`. */
export interface ModelDetectedLimits {
  contextWindowTokens: number | null;
  maxOutputTokens: number | null;
  supportsImages: boolean | null;
  supportsTools: boolean | null;
}

export interface ModelCatalogEntry {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  /** Exact Vertex AI Model Garden publisher slug (e.g. `google`, `anthropic`, `deepseek-ai`, `mistralai`, `zai-org`). */
  publisherId?: string | null;
  tier: ModelTier;
  enabled: boolean;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  /** Optional cache-write price in USD per 1M tokens (`null`/omitted = unset). */
  cacheWriteUsdPer1m?: number | null;
  /** Optional UTC ISO-8601 timestamp when `cacheWriteUsdPer1m` takes effect (`null`/omitted = immediate/unset). */
  cacheWriteEffectiveAt?: string | null;
  thinkingOutputUsdPer1m: number;
  longContextThreshold: number;
  longContextMultiplier: number;
  downgradeTargetModelId: string | null;
  /** Optional ordered failover/fallback model IDs tried if this model is unavailable or throttled. */
  fallbackModelIds?: string[] | null;
  /** Optional explicit reasoning effort levels (`null`/omitted = adaptive pattern; `[]` = disabled). */
  effortLevels?: EffortLevel[] | null;
  /** Context window in tokens, set by an admin (`null`/omitted = automatic). */
  contextWindowTokens?: number | null;
  /** Longest answer in tokens, set by an admin (`null`/omitted = automatic). */
  maxOutputTokens?: number | null;
  /** Whether the model reads images, set by an admin (`null`/omitted = automatic). */
  supportsImages?: boolean | null;
  /** What is known about the model without the overrides. Filled in by the API, never stored. */
  detectedLimits?: ModelDetectedLimits | null;
  /** True when the live LiteLLM Gateway actively serves this model via `/v1/models` (undefined when offline). */
  servedByGateway?: boolean;
  deploymentBackend?: ModelDeploymentBackend;
  wireProtocol?: ModelWireProtocol;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  allowKeylessAuth?: boolean;
  credentialId?: string | null;
  credentialName?: string | null;
  litellmModelId?: string | null;
  lifecycleStatus?: ModelLifecycleStatus;
  egressBoundary?: ModelEgressBoundary;
  billingReconciliation?: ModelBillingReconciliation;
  pilotTeamIds?: string[];
  deprecationNotice?: string | null;
  replacementModelId?: string | null;
  complianceApprovedBy?: string | null;
  complianceApprovedAt?: string | null;
  lastLiveTestAt?: string | null;
  lastLiveTestStatus?: ModelLiveTestStatus | null;
  lastLiveTestLatencyMs?: number | null;
  lastLiveTestError?: string | null;
  lastLiveTestRemediation?: string | null;
  routeSyncStatus?: ModelRouteSyncStatus;
  updatedAt?: string;
}

export interface CreateModelCatalogInput {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  /** Exact Vertex AI Model Garden publisher slug (e.g. `google`, `anthropic`, `deepseek-ai`, `mistralai`, `zai-org`). */
  publisherId?: string | null;
  tier: ModelTier;
  enabled?: boolean;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m?: number;
  /** Optional cache-write price in USD per 1M tokens (`null`/omitted = unset). */
  cacheWriteUsdPer1m?: number | null;
  /** Optional UTC ISO-8601 timestamp when `cacheWriteUsdPer1m` takes effect (`null`/omitted = unset). */
  cacheWriteEffectiveAt?: string | null;
  thinkingOutputUsdPer1m?: number;
  longContextThreshold?: number;
  longContextMultiplier?: number;
  downgradeTargetModelId?: string | null;
  fallbackModelIds?: string[] | null;
  /** Optional explicit reasoning effort levels (`null`/omitted = adaptive pattern; `[]` = disabled). */
  effortLevels?: EffortLevel[] | null;
  /** Context window in tokens, set by an admin (`null`/omitted = automatic). */
  contextWindowTokens?: number | null;
  /** Longest answer in tokens, set by an admin (`null`/omitted = automatic). */
  maxOutputTokens?: number | null;
  /** Whether the model reads images, set by an admin (`null`/omitted = automatic). */
  supportsImages?: boolean | null;
  deploymentBackend?: ModelDeploymentBackend;
  wireProtocol?: ModelWireProtocol;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  allowKeylessAuth?: boolean;
  credentialId?: string | null;
  credentialName?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  litellmModelId?: string | null;
  lifecycleStatus?: ModelLifecycleStatus;
  egressBoundary?: ModelEgressBoundary;
  billingReconciliation?: ModelBillingReconciliation;
  pilotTeamIds?: string[];
  deprecationNotice?: string | null;
  replacementModelId?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  complianceApprovedBy?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  complianceApprovedAt?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  lastLiveTestAt?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  lastLiveTestStatus?: ModelLiveTestStatus | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  lastLiveTestLatencyMs?: number | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  lastLiveTestError?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  lastLiveTestRemediation?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by CreateModelCatalogInputSchema. */
  routeSyncStatus?: ModelRouteSyncStatus;
  verificationToken?: string;
  enforcePreFlightCheck?: boolean;
  complianceAcknowledged?: boolean;
  /** Write-only inline API key (rejected when allowManagedVaultApiKeys === false; prefer credentialId). */
  inlineApiKey?: string;
}

export interface UpdateModelCatalogInput {
  displayName?: string;
  provider?: ModelProvider;
  /** Exact Vertex AI Model Garden publisher slug (e.g. `google`, `anthropic`, `deepseek-ai`, `mistralai`, `zai-org`). */
  publisherId?: string | null;
  tier?: ModelTier;
  enabled?: boolean;
  inputUsdPer1m?: number;
  outputUsdPer1m?: number;
  cachedInputUsdPer1m?: number;
  /** Optional cache-write price in USD per 1M tokens (`null` = clear, omitted = no change). */
  cacheWriteUsdPer1m?: number | null;
  /** Optional UTC ISO-8601 timestamp when `cacheWriteUsdPer1m` takes effect (`null` = clear, omitted = no change). */
  cacheWriteEffectiveAt?: string | null;
  thinkingOutputUsdPer1m?: number;
  longContextThreshold?: number;
  longContextMultiplier?: number;
  downgradeTargetModelId?: string | null;
  fallbackModelIds?: string[] | null;
  /** Optional explicit reasoning effort levels (`null`/omitted = adaptive pattern; `[]` = disabled). */
  effortLevels?: EffortLevel[] | null;
  /** Context window in tokens, set by an admin (`null` = automatic, omitted = no change). */
  contextWindowTokens?: number | null;
  /** Longest answer in tokens, set by an admin (`null` = automatic, omitted = no change). */
  maxOutputTokens?: number | null;
  /** Whether the model reads images, set by an admin (`null` = automatic, omitted = no change). */
  supportsImages?: boolean | null;
  deploymentBackend?: ModelDeploymentBackend;
  wireProtocol?: ModelWireProtocol;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  allowKeylessAuth?: boolean;
  credentialId?: string | null;
  credentialName?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  litellmModelId?: string | null;
  lifecycleStatus?: ModelLifecycleStatus;
  egressBoundary?: ModelEgressBoundary;
  billingReconciliation?: ModelBillingReconciliation;
  pilotTeamIds?: string[];
  deprecationNotice?: string | null;
  replacementModelId?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  complianceApprovedBy?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  complianceApprovedAt?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  lastLiveTestAt?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  lastLiveTestStatus?: ModelLiveTestStatus | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  lastLiveTestLatencyMs?: number | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  lastLiveTestError?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  lastLiveTestRemediation?: string | null;
  /** @internal Server-managed only; stripped from external HTTP requests by UpdateModelCatalogInputSchema. */
  routeSyncStatus?: ModelRouteSyncStatus;
  verificationToken?: string;
  complianceAcknowledged?: boolean;
  /** Write-only inline API key (rejected when allowManagedVaultApiKeys === false; prefer credentialId). */
  inlineApiKey?: string;
}

export type CreateModelInput = CreateModelCatalogInput;
export type UpdateModelInput = UpdateModelCatalogInput;

export interface ModelRoutingRuleItem {
  modelId: string;
  /** `null` = follow global default, `'__none__'` = never downgrade, or explicit target model ID. */
  downgradeTargetModelId: string | null;
  /** Empty array = follow global `defaultFallbackModelIds`; non-empty = per-model error failover chain. */
  fallbackModelIds: string[];
  displayName?: string;
  provider?: ModelProvider;
  tier?: ModelTier;
  enabled?: boolean;
  inputUsdPer1m?: number;
  outputUsdPer1m?: number;
  effectiveDowngradeModelId?: string | null;
  effectiveDowngradeSource?: 'global' | 'custom' | 'never' | 'economy_floor';
  effectiveFallbackModelIds?: string[];
  downgradeSavingsPct?: number | null;
}

export interface ModelRoutingRulesResponse {
  autoDowngradeEnabled: boolean;
  defaultDowngradeModelId: string | null;
  defaultFallbackModelIds: string[];
  downgradeThresholdPct: number;
  items: ModelRoutingRuleItem[];
  updatedAt?: string;
}

export interface UpdateModelRoutingRulesInput {
  autoDowngradeEnabled?: boolean;
  defaultDowngradeModelId?: string | null;
  defaultFallbackModelIds?: string[];
  downgradeThresholdPct?: number;
  overrides?: Array<{
    modelId: string;
    downgradeTargetModelId?: string | null;
    fallbackModelIds?: string[];
  }>;
}

/** Provider credential vault metadata (NEVER includes raw secret material). */
export interface ProviderCredential {
  credentialId: string;
  name: string;
  provider: ModelProvider;
  storageMode: ProviderCredentialStorageMode;
  secretManagerRef: string | null;
  maskedKeyPreview: string | null;
  keyFingerprintSha256: string | null;
  litellmCredentialName: string | null;
  apiBase: string | null;
  apiVersion: string | null;
  status: ProviderCredentialStatus;
  lastTestedAt: string | null;
  lastTestStatus: 'passed' | 'failed' | null;
  lastTestMessage: string | null;
  rotatedAt: string | null;
  expiresAt: string | null;
  boundModelCount?: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProviderCredentialInput {
  credentialId?: string;
  name: string;
  provider: ModelProvider;
  storageMode: ProviderCredentialStorageMode;
  secretManagerRef?: string | null;
  /** Write-only external provider API key (used only when storageMode === 'litellm_encrypted_vault'). */
  apiKey?: string | null;
  litellmCredentialName?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  expiresAt?: string | null;
}

export interface UpdateProviderCredentialInput {
  name?: string;
  provider?: ModelProvider;
  storageMode?: ProviderCredentialStorageMode;
  secretManagerRef?: string | null;
  litellmCredentialName?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  status?: ProviderCredentialStatus;
  expiresAt?: string | null;
}

export interface RotateProviderCredentialInput {
  secretManagerRef?: string | null;
  /** Write-only replacement API key (used only when storageMode === 'litellm_encrypted_vault'). */
  apiKey?: string | null;
  expiresAt?: string | null;
  reason?: string;
}

export interface TestProviderCredentialInput {
  credentialId?: string | null;
  provider?: ModelProvider;
  storageMode?: ProviderCredentialStorageMode;
  secretManagerRef?: string | null;
  /** Write-only external provider API key for draft connectivity testing. */
  apiKey?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  probeModelId?: string | null;
  persistStatus?: boolean;
}

export interface ProviderCredentialTestResponse {
  ok: boolean;
  storageMode: ProviderCredentialStorageMode;
  latencyMs: number;
  message: string;
  maskedKeyPreview?: string | null;
  discoveredUpstreamModels?: string[];
  remediation?: string | null;
}

export interface ModelOnboardingReadinessCheck {
  id: string;
  label: string;
  severity: 'critical' | 'warning' | 'info';
  status: 'pass' | 'warn' | 'fail';
  latencyMs?: number;
  detail: string;
  remediation?: string | null;
}

export interface ExpiringCredentialAlert {
  credentialId: string;
  displayName: string;
  provider: string;
  expiresAt: string;
  expired: boolean;
  daysRemaining: number;
}

export interface ModelOnboardingReadinessResponse {
  overallStatus: 'completed' | 'degraded' | 'blocked';
  readyToOnboard: boolean;
  checkedAt: string;
  checks: ModelOnboardingReadinessCheck[];
  gatewayStoreModelInDb: boolean;
  allowManagedVaultApiKeys: boolean;
  allowPrivateVpcEndpoints?: boolean;
  defaultGcpProjectId: string | null;
  defaultGcpRegion: string;
  activeModelArmorMode: ModelArmorMode;
  expiringCredentials?: ExpiringCredentialAlert[];
}

export interface ModelCandidateTestCheck {
  id: string;
  label: string;
  severity: 'critical' | 'warning' | 'info';
  status: 'pass' | 'warn' | 'fail' | 'skipped';
  latencyMs?: number;
  detail: string;
  remediation?: string | null;
  rawDetail?: string | null;
}

export interface ModelCandidateTestInput {
  modelId: string;
  displayName?: string;
  provider: ModelProvider;
  publisherId?: string | null;
  tier?: ModelTier;
  deploymentBackend?: ModelDeploymentBackend;
  wireProtocol?: ModelWireProtocol;
  upstreamModelId?: string | null;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  vertexEndpointId?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  awsRegion?: string | null;
  extraHeaders?: Record<string, string> | null;
  authHeaderName?: string | null;
  authHeaderPrefix?: string | null;
  allowKeylessAuth?: boolean;
  credentialId?: string | null;
  /** Write-only inline API key for candidate pre-flight test (rejected if allowManagedVaultApiKeys === false). */
  inlineApiKey?: string;
  inputUsdPer1m?: number;
  outputUsdPer1m?: number;
  cachedInputUsdPer1m?: number;
  thinkingOutputUsdPer1m?: number;
  longContextThreshold?: number;
  longContextMultiplier?: number;
  lifecycleStatus?: ModelLifecycleStatus;
  complianceAcknowledged?: boolean;
  allowExisting?: boolean;
  probePrompt?: string;
  maxOutputTokens?: number;
}

export interface ModelCandidateTestResponse {
  ok: boolean;
  preFlightStatus: ModelPreFlightStatus;
  canPublish: boolean;
  verificationToken: string | null;
  verificationExpiresAt: string | null;
  specFingerprint: string;
  testedAt: string;
  totalLatencyMs: number;
  completedChecks: number;
  totalChecks: number;
  checks: ModelCandidateTestCheck[];
  probeResponseText?: string;
  probeUsage?: {
    inputTokens: number;
    outputTokens: number;
    estimatedUsd: number;
  };
  detectedWireProtocol: ModelWireProtocol;
  egressBoundary: ModelEgressBoundary;
  billingReconciliation: ModelBillingReconciliation;
}

export interface ModelGardenPreset {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  deploymentBackend: ModelDeploymentBackend;
  wireProtocol: ModelWireProtocol;
  upstreamModelId: string;
  defaultLocation: string;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  /** Optional cache-write price in USD per 1M tokens (`null`/omitted = unset). */
  cacheWriteUsdPer1m?: number | null;
  /** Optional UTC ISO-8601 timestamp when `cacheWriteUsdPer1m` takes effect (`null`/omitted = immediate/unset). */
  cacheWriteEffectiveAt?: string | null;
  thinkingOutputUsdPer1m: number;
  longContextThreshold: number;
  longContextMultiplier: number;
  description: string;
  isLiveDiscovered?: boolean;
  resourceName?: string;
  /** Exact Vertex AI Model Garden publisher slug (e.g. `google`, `anthropic`, `deepseek-ai`, `zai-org`). */
  publisher?: string;
  /** Vertex AI publisher model version identifier (e.g. `default`, `001`, `20251001`). */
  versionId?: string;
  launchStage?: ModelGardenLaunchStage;
  /** Live-discovered Vertex AI locations supporting this MaaS model (e.g. `['global', 'us-central1']`). */
  supportedLocations?: string[];
  pricingSource?: ModelGardenPricingSource;
  gcpEnablementStatus?: ModelGardenEnablementStatus;
  /** Partner Service Usage service name parsed from `supportedActions.requestAccess` (`*.cloudpartnerservices.goog`). */
  partnerServiceName?: string | null;
  consoleEnableUrl?: string | null;
  requiresDataSharingProvider?: ModelGardenDataSharingProvider | null;
  openSourceCategory?: string | null;
}

export interface ModelGardenDedicatedEndpoint {
  endpointId: string;
  displayName: string;
  location: string;
  resourceName: string;
  deployedModelsCount: number;
  dedicatedEndpointDns?: string | null;
  dedicatedEndpointEnabled?: boolean;
  deployedModels?: Array<{
    id: string;
    displayName: string;
    model?: string;
  }>;
}

export interface ModelGardenDiscoveryResponse {
  projectId: string | null;
  location: string;
  liveDiscoveryStatus: 'live' | 'presets_only';
  liveDiscoveryMessage: string | null;
  presets: ModelGardenPreset[];
  dedicatedEndpoints: ModelGardenDedicatedEndpoint[];
  serviceUsageChecked?: boolean;
  pricingHintsSource?: ModelGardenPricingHintsSource;
  discoveredPublishers?: string[];
  cachedAt?: string | null;
}

export interface ModelGardenModelStatusQuery {
  publisher: string;
  modelSlug: string;
  location?: string;
  projectId?: string;
  partnerServiceName?: string | null;
}

export interface ModelGardenModelStatusResponse {
  publisher: string;
  modelSlug: string;
  location: string;
  projectId: string | null;
  gcpEnablementStatus: ModelGardenEnablementStatus;
  eulaAccepted?: boolean | null;
  partnerServiceName?: string | null;
  partnerServiceEnabled?: boolean | null;
  dataSharingEnabledProvider?: string | null;
  consoleEnableUrl?: string | null;
  cliCommand?: string | null;
  canEnableInApp: boolean;
  checkedAt: string;
}

export interface EnableModelGardenStep {
  id: string;
  label: string;
  status: EnableModelGardenStepStatus;
  detail: string;
}

export interface EnableModelGardenModelInput {
  publisher: string;
  modelSlug: string;
  location?: string;
  projectId?: string;
  partnerServiceName?: string | null;
  acceptEula?: boolean;
  enablePartnerService?: boolean;
  enableDataSharingProvider?: ModelGardenDataSharingProvider | null;
  confirmDataSharingConsent?: boolean;
}

export interface EnableModelGardenModelResponse {
  ok: boolean;
  status: EnableModelGardenStatus;
  steps: EnableModelGardenStep[];
  consoleEnableUrl?: string | null;
  cliCommand?: string | null;
  message: string;
}

export interface QuickActivateModelGardenInput {
  publisher: string;
  modelSlug: string;
  displayName?: string;
  modelId?: string;
  location?: string;
  projectId?: string;
  inputUsdPer1m?: number;
  outputUsdPer1m?: number;
  cachedInputUsdPer1m?: number;
  thinkingOutputUsdPer1m?: number;
  tier?: ModelTier;
  lifecycleStatus?: 'active' | 'pilot';
  pilotTeamIds?: string[];
  downgradeTargetModelId?: string | null;
}

export interface ModelGardenEnablementActionRequired {
  code: ModelGardenEnablementActionCode;
  provider?: ModelGardenDataSharingProvider | null;
  partnerServiceName?: string | null;
  consoleEnableUrl?: string | null;
  message: string;
  triedLocations?: string[];
  rawDetail?: string | null;
}

export interface QuickActivateModelGardenResponse {
  ok: boolean;
  activated: boolean;
  model?: ModelCatalogEntry;
  probe: ModelCandidateTestResponse;
  enablementActionRequired?: ModelGardenEnablementActionRequired | null;
  triedLocations?: string[];
}

export interface PromoteModelLifecycleInput {
  lifecycleStatus: ModelLifecycleStatus;
  pilotTeamIds?: string[];
  deprecationNotice?: string | null;
  replacementModelId?: string | null;
  verificationToken?: string;
  complianceAcknowledged?: boolean;
}

export interface CostCalculationInput {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  thinkingTokens?: number;
  pricingEntry?: Pick<
    ModelCatalogEntry,
    | 'inputUsdPer1m'
    | 'outputUsdPer1m'
    | 'cachedInputUsdPer1m'
    | 'thinkingOutputUsdPer1m'
    | 'longContextThreshold'
    | 'longContextMultiplier'
  >;
}

export interface CostBreakdown {
  modelId: string;
  resolvedModelId: string;
  billableInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  inputCostMicroUsd: number;
  inputCostUsd: number;
  cachedInputCostMicroUsd: number;
  cachedInputCostUsd: number;
  outputCostMicroUsd: number;
  outputCostUsd: number;
  thinkingCostMicroUsd: number;
  thinkingCostUsd: number;
  costMicroUsd: number;
  costUsd: number;
  cacheSavingsMicroUsd: number;
  cacheSavingsUsd: number;
  longContextApplied: boolean;
  multiplier: number;
  /** True when the model was missing from both the live catalog and default pricing table and fallback rates were used. */
  hasFallbackPricing?: boolean;
}

// ---------------------------------------------------------------------------
// (d) Operations & Guardrail Settings CRUD
// ---------------------------------------------------------------------------

export interface OpsSettings {
  modelArmorMode: ModelArmorMode;
  modelArmorTemplateId: string;
  /** Action taken when Model Armor flags a tool result for prompt injection (`leave_out` default, or `stop_call`). */
  modelArmorToolResultPiAction?: ModelArmorToolResultPiAction;
  failClosedOnRedisError: boolean;
  slackWebhookUrl: string | null;
  teamsWebhookUrl: string | null;
  alertEmailRecipients: string[];
  defaultResetTimezone: string;
  gatewayPublicHost: string;
  controlPlaneHost: string;
  promptAuditRetentionDays: number;
  autoDowngradeEnabled: boolean;
  /** Optional org-wide default downgrade model ID when a scope does not specify a custom downgradeMap (null = dynamically pick cheapest enabled economy model). */
  defaultDowngradeModelId?: string | null;
  /** Optional org-wide default ordered failover chain tried on upstream 429/5xx/timeouts when a model has no per-model fallback list. */
  defaultFallbackModelIds?: string[];
  /** Enables Phase 1 static virtual keys (Testing / POC Only). Set false for hardened mTLS production. */
  allowPhase1StaticKeys: boolean;
  /** Enables LiteLLM encrypted vault storage for external provider API keys (default true; set false to require GCP ADC or Secret Manager). */
  allowManagedVaultApiKeys?: boolean;
  /** Allows private VPC / RFC1918 / .internal custom endpoints for self-hosted model servers (default false; cloud metadata & loopback always blocked). */
  allowPrivateVpcEndpoints?: boolean;
  /** Optional allowlist of private hostnames, wildcard host patterns (*.internal), or IP/CIDR blocks allowed when allowPrivateVpcEndpoints is true. */
  allowedPrivateEndpointHosts?: string[];
  /** Default monthly USD cap applied to newly provisioned users (IAP JIT, IdP sync, self-enroll). */
  defaultUserMonthlyUsdLimit?: number;
  /** Default daily USD cap applied to newly provisioned users. */
  defaultUserDailyUsdLimit?: number | null;
  /** Configurable fixed-seat benchmark (USD / user / month) for PAYG vs seat ROI calculation. Set 0 to disable. */
  seatBenchmarkUsdPerUser?: number;
  /** True once an admin has entered the organization's real seat price. The seat comparison stays hidden until then. */
  seatPriceConfirmed?: boolean;
  /** Target prompt cache hit rate (%) used to quantify missed prompt cache savings in FinOps Efficiency diagnostics. */
  cacheTargetPct?: number;
  /** Hourly single-user USD threshold that flags a potential runaway agentic loop. */
  runawayHourlyUsdThreshold?: number;
  /** Hourly single-user request count threshold that flags a potential runaway agentic loop. */
  runawayHourlyReqThreshold?: number;
  bqBillingExportTable: string | null;
  /** Primary Source 3 (Direct Vertex AI PAYG): Vertex AI Request-Response BigQuery logging table */
  bqAgyVertexDirectTable?: string | null;
  /** Secondary Source 3 (Direct Vertex AI PAYG): Cloud Audit Logs BigQuery sink for aiplatform.googleapis.com (WIF & Cloud Identity attribution) */
  bqAgyVertexAuditTable?: string | null;
  /** Deployment operating profile (`enterprise` vs `government_citizen`). */
  deploymentProfile?: DeploymentProfile;
  /** Enables Zero-Key-Exposure ES256 + RFC 9449 DPoP broker token issuance (`agy_bt_...`). */
  zeroExposureBrokerEnabled?: boolean;
  /** Short-lived broker access token TTL in seconds (default 900, range 300–3600). */
  brokerAccessTokenTtlSeconds?: number;
  /** Rotating device refresh token TTL in days (default 14, range 1–90). */
  brokerRefreshTokenTtlDays?: number;
  /** Maximum active enrolled devices allowed per user/citizen (default 2, range 1–10). */
  maxDevicesPerUser?: number;
  /** Restricts gateway requests to Antigravity / agy-connect clients only when true. */
  enforceAntigravityClientOnly?: boolean;
  /** Enforces HMAC-hashed citizen national ID deduplication on provisioning/handoff. */
  requireCitizenIdDedup?: boolean;
  /** Enables the official Antigravity IDE extension distribution channel. */
  distIdeExtensionEnabled?: boolean;
  /** Enables signed OS desktop installer downloads (.pkg, .msi, .deb, .rpm). */
  distDesktopInstallerEnabled?: boolean;
  /** Enables enterprise MDM deployment kits (Jamf, Intune, Linux systemd). */
  distMdmKitsEnabled?: boolean;
  /** Enables hosted browser cloud IDE workspace distribution channel. */
  distBrowserWorkspaceEnabled?: boolean;
  /** Enables the optional always-on terminal agent (`agy-connect`) distribution channel (default false). */
  distTerminalAgentEnabled?: boolean;
  /** Explicit admin opt-in for pipe-to-shell setup/uninstall scripts (default false globally). */
  allowPipeToShellInstallers?: boolean;
  /** Primary user-facing onboarding distribution channel. */
  primaryDistributionChannel?: PrimaryDistributionChannel;
  /** Publisher.extension identifier used for `antigravity://<publisherId>/enroll` deep links. */
  extensionPublisherId?: string;
  /** Optional safe https:// URL to the Antigravity IDE extension marketplace listing. */
  extensionMarketplaceUrl?: string | null;
  /** Optional safe https:// official download domain used as preferred base for setup artifacts. */
  officialDownloadDomain?: string | null;
  /** Optional safe https:// URL for a hosted browser cloud IDE workspace. */
  hostedCloudIdeUrl?: string | null;
  /** Preferred display currency for executive & developer UI formatting (canonical accounting remains USD). */
  displayCurrency?: DisplayCurrency;
  /** Units of displayCurrency per 1 USD (e.g. 35.0 for THB, 1.0 for USD). */
  exchangeRateToUsd?: number;
  /** Optional max USD threshold for automatic top-up approval (null/0 = disabled). */
  topupAutoApproveMaxUsd?: number | null;
  /** Optional USD threshold above which top-up requests escalate to a BU Admin. */
  topupBuAdminThresholdUsd?: number | null;
  /** Optional USD threshold above which top-up requests escalate to an Org Admin. */
  topupOrgAdminThresholdUsd?: number | null;
  /** When true (default), org_admin users may approve their own pending top-up requests (recorded with explicit audit metadata). */
  allowOrgAdminSelfApproval?: boolean;
  /** Default per-run USD spend cap pre-filled in Coding Agent Evaluations (default $2.00). */
  evalDefaultMaxBudgetUsd?: number;
  /** Hard per-run USD spend ceiling enforced for Coding Agent Evaluations (default $25.00, max $500.00). */
  evalHardMaxBudgetUsd?: number;
  /** Optional minimum required Antigravity / agy-connect client semver (null = disabled). */
  minClientVersion?: string | null;
  /** Custom fiscal billing cycle start day of month (1..28, default 1). */
  billingCycleStartDay?: number;
  /** Scheduled billing cycle start day of month (1..28) pending for the next period, or null when none is scheduled. */
  pendingBillingCycleStartDay?: number | null;
  /** ISO-8601 timestamp when `pendingBillingCycleStartDay` takes effect, or null when none is scheduled. */
  pendingBillingCycleEffectiveAt?: string | null;
  /** Workstation runtime governance rules rendered into Antigravity `admin_settings.json` (requires CLI 1.5.30+). */
  laptopSafetyPolicy?: LaptopSafetyPolicy;
  /** Lets GitHub Copilot use the company's models (default true). When false, the Gateway refuses requests from Copilot. */
  copilotEnabled?: boolean;
  /** Optional default model ID suggested to GitHub Copilot clients (`null` = unset). */
  copilotDefaultModelId?: string | null;
  /** Optional small/fast task model ID suggested to GitHub Copilot clients (default `'gemini-4-hydrogen'`, `null` = cleared). */
  copilotSmallTaskModelId?: string | null;
  /** Lets Claude Code use the company's models (default false). When false, the Gateway refuses requests from Claude Code. */
  claudeCodeEnabled?: boolean;
  /** Optional default model ID suggested to Claude Code clients (`null` = unset). */
  claudeCodeDefaultModelId?: string | null;
  /** Optional small/fast task model ID suggested to Claude Code clients (`null` = unset). */
  claudeCodeSmallTaskModelId?: string | null;
  /** Optional Opus-tier model ID override suggested to Claude Code clients (`null` = unset). */
  claudeCodeOpusModelId?: string | null;
  /** Optional Sonnet-tier model ID override suggested to Claude Code clients (`null` = unset). */
  claudeCodeSonnetModelId?: string | null;
  /** When true, instructs Claude Code clients to disable non-essential outbound traffic (default false). */
  claudeCodeDisableNonessentialTraffic?: boolean;
  /** Lets OpenAI Codex use the company's models (default false). When false, the Gateway refuses requests from Codex. */
  codexEnabled?: boolean;
  /** Optional default model ID suggested to OpenAI Codex clients (`null` = unset). */
  codexDefaultModelId?: string | null;
  /** Optional default reasoning effort suggested to OpenAI Codex clients (`null` = unset). */
  codexReasoningEffort?: CodexReasoningEffort | null;
  updatedBy?: string | null;
  updatedAt: string;
}

export interface UpdateOpsSettingsInput {
  modelArmorMode?: ModelArmorMode;
  modelArmorTemplateId?: string;
  modelArmorToolResultPiAction?: ModelArmorToolResultPiAction;
  failClosedOnRedisError?: boolean;
  slackWebhookUrl?: string | null;
  teamsWebhookUrl?: string | null;
  alertEmailRecipients?: string[];
  defaultResetTimezone?: string;
  gatewayPublicHost?: string;
  controlPlaneHost?: string;
  promptAuditRetentionDays?: number;
  autoDowngradeEnabled?: boolean;
  defaultDowngradeModelId?: string | null;
  defaultFallbackModelIds?: string[];
  allowPhase1StaticKeys?: boolean;
  allowManagedVaultApiKeys?: boolean;
  allowPrivateVpcEndpoints?: boolean;
  allowedPrivateEndpointHosts?: string[];
  defaultUserMonthlyUsdLimit?: number;
  defaultUserDailyUsdLimit?: number | null;
  seatBenchmarkUsdPerUser?: number;
  seatPriceConfirmed?: boolean;
  cacheTargetPct?: number;
  runawayHourlyUsdThreshold?: number;
  runawayHourlyReqThreshold?: number;
  bqBillingExportTable?: string | null;
  bqAgyVertexDirectTable?: string | null;
  bqAgyVertexAuditTable?: string | null;
  deploymentProfile?: DeploymentProfile;
  zeroExposureBrokerEnabled?: boolean;
  brokerAccessTokenTtlSeconds?: number;
  brokerRefreshTokenTtlDays?: number;
  maxDevicesPerUser?: number;
  enforceAntigravityClientOnly?: boolean;
  requireCitizenIdDedup?: boolean;
  distIdeExtensionEnabled?: boolean;
  distDesktopInstallerEnabled?: boolean;
  distMdmKitsEnabled?: boolean;
  distBrowserWorkspaceEnabled?: boolean;
  distTerminalAgentEnabled?: boolean;
  allowPipeToShellInstallers?: boolean;
  primaryDistributionChannel?: PrimaryDistributionChannel;
  extensionPublisherId?: string;
  extensionMarketplaceUrl?: string | null;
  officialDownloadDomain?: string | null;
  hostedCloudIdeUrl?: string | null;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  topupAutoApproveMaxUsd?: number | null;
  topupBuAdminThresholdUsd?: number | null;
  topupOrgAdminThresholdUsd?: number | null;
  allowOrgAdminSelfApproval?: boolean;
  evalDefaultMaxBudgetUsd?: number;
  evalHardMaxBudgetUsd?: number;
  minClientVersion?: string | null;
  billingCycleStartDay?: number;
  pendingBillingCycleStartDay?: number | null;
  pendingBillingCycleEffectiveAt?: string | null;
  /** Full workstation safety policy to store, or `null` to reset to defaults. */
  laptopSafetyPolicy?: LaptopSafetyPolicy | null;
  copilotEnabled?: boolean;
  copilotDefaultModelId?: string | null;
  copilotSmallTaskModelId?: string | null;
  claudeCodeEnabled?: boolean;
  claudeCodeDefaultModelId?: string | null;
  claudeCodeSmallTaskModelId?: string | null;
  claudeCodeOpusModelId?: string | null;
  claudeCodeSonnetModelId?: string | null;
  claudeCodeDisableNonessentialTraffic?: boolean;
  codexEnabled?: boolean;
  codexDefaultModelId?: string | null;
  codexReasoningEffort?: CodexReasoningEffort | null;
  /** Optional optimistic concurrency guard: must match current `opsSettings.updatedAt` or fail with 409 STALE_SETTINGS. */
  expectedUpdatedAt?: string;
  updatedBy?: string;
}

// ---------------------------------------------------------------------------
// (e) Top-Up Approval & Emergency Ops Workflow
// ---------------------------------------------------------------------------

export interface TopUpRequest {
  requestId: string;
  requesterUserId: string | null;
  /** Immutable actor user ID who originally submitted this request (for SoD enforcement). */
  submittedByUserId?: string | null;
  requesterEmail: string;
  requesterName: string;
  scopeType: TopUpScopeType;
  scopeId: string;
  scopeName: string;
  requestedUsd: number;
  /** The amount granted, when the approver chose another amount than the one asked for. */
  approvedUsd?: number | null;
  durationDays: number;
  /** Whether a personal top-up boosts daily allowance ('daily') or a monthly pool/ceiling ('monthly'). */
  targetPeriod?: TopUpTargetPeriod;
  justification: string;
  status: TopUpStatus;
  approverEmail: string | null;
  /** Display name of the approver/reviewer, when they have a user account. */
  approverName?: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  expiresAt: string | null;
  /** ISO-8601 timestamp when the upcoming-expiry warning was sent for this top-up, or null. */
  expiryWarningSentAt?: string | null;
  /** Number of unique people attached to this open request (original requester plus supporters). */
  requesterCount?: number;
  /** Additional user IDs who joined this request after it was opened. */
  supporterUserIds?: string[];
  /** Nearest-approver escalation tier (0 = team manager, 1 = unit admin, 2 = org admin). */
  escalationStage?: number;
  /** ISO-8601 timestamp of the most recent escalation or initial approver notification. */
  lastEscalatedAt?: string | null;
  /** Server-evaluated authorization flag indicating whether the signed-in actor can decide this request. */
  canDecide?: boolean;
  /** True when the signed-in requester may withdraw this pending request directly. */
  canWithdraw?: boolean;
  /** True when an org_admin is deciding their own request under the audited admin self-approval policy. */
  selfAdminOverride?: boolean;
  /** Live spend & cap context of the target scope when viewing pending approvals. */
  scopeMonthlySpendUsd?: number;
  scopeEffectiveLimitUsd?: number;
  scopeUtilizationPct?: number;
  createdAt: string;
}

export interface CreateTopUpInput {
  requesterUserId?: string;
  scopeType: TopUpScopeType;
  scopeId: string;
  requestedUsd: number;
  durationDays?: number;
  targetPeriod?: TopUpTargetPeriod;
  justification: string;
}

export interface DecideTopUpInput {
  decision: 'approved' | 'rejected';
  /** Grants this amount instead of the one asked for. Only with `approved`. */
  approvedUsd?: number;
  /** Optional new personal monthly ceiling in USD to apply on approval. Only with `approved`. */
  newMonthlyCeilingUsd?: number | null;
  /** Optional USD amount to add to the personal monthly ceiling on approval. Only with `approved`. */
  monthlyCeilingIncreaseUsd?: number | null;
  approverEmail?: string;
  decisionNote?: string;
}

export interface EmergencyTopUpInput {
  scopeType: ScopeType;
  scopeId: string;
  amountUsd: number;
  durationDays?: number;
  targetPeriod?: TopUpTargetPeriod;
  reason?: string;
  operatorEmail?: string;
}

// ---------------------------------------------------------------------------
// (f) Identity & Access (Entra ID + GCP Cloud Identity)
// ---------------------------------------------------------------------------

export interface DiscoveredIdpGroup {
  groupId: string;
  displayName: string;
  resourceName?: string;
  memberCount?: number;
  provider: IdpProvider;
}

export interface IdpConfig {
  activeProvider: IdpProvider;
  entraTenantId: string;
  entraClientId: string;
  entraIssuerUrl: string;
  gcpClientId: string;
  gcpDomain: string;
  gcpCustomerId: string;
  oidcIssuerUrl: string;
  oidcClientId: string;
  oidcGroupsClaim: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  unmappedUserPolicy: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId: string | null;
  allowLocalSelfRegistration: boolean;
  bootstrapAdminRetired: boolean;
  /** Synchronized with `!bootstrapAdminRetired`; controls whether local password auth is permitted. */
  localAuthEnabled?: boolean;
  /** When true on a single-IdP `idp_only` deployment, `/login` auto-redirects to the primary SSO provider. */
  autoRedirectSso?: boolean;
  /** Require TOTP MFA for local `org_admin` password and break-glass logins. */
  requireAdminMfa?: boolean;
  syncIntervalMinutes: number;
  lastSyncAt: string | null;
  lastVerifiedSsoAt?: string | null;
  lastVerifiedAdminSsoAt?: string | null;
  lastVerifiedAdminSsoEmail?: string | null;
  lastSyncMode?: string | null;
  lastSyncGroupsDiscovered?: number | null;
  lastOffboardSkippedReason?: string | null;
  lastSyncFailedAt?: string | null;
  lastSyncError?: string | null;
  lastLiveTestAt?: string | null;
  lastLiveTestStatus?: IdpLiveTestStatus | null;
  lastLiveTestSummary?: string | null;
  accountLinkingPolicy?: AccountLinkingPolicy;
  multiIdpConflictPolicy?: MultiIdpConflictPolicy;
  crossSourceOffboardPolicy?: CrossSourceOffboardPolicy;
  autoOffboardEnabled: boolean;
  updatedAt: string;
}

export interface UpdateIdpConfigInput {
  activeProvider?: IdpProvider;
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpClientId?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  unmappedUserPolicy?: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId?: string | null;
  allowLocalSelfRegistration?: boolean;
  bootstrapAdminRetired?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  syncIntervalMinutes?: number;
  lastLiveTestAt?: string | null;
  lastLiveTestStatus?: IdpLiveTestStatus | null;
  lastLiveTestSummary?: string | null;
  accountLinkingPolicy?: AccountLinkingPolicy;
  multiIdpConflictPolicy?: MultiIdpConflictPolicy;
  crossSourceOffboardPolicy?: CrossSourceOffboardPolicy;
  autoOffboardEnabled?: boolean;
}

export interface UpdateMultiIdpPoliciesInput {
  accountLinkingPolicy?: AccountLinkingPolicy;
  multiIdpConflictPolicy?: MultiIdpConflictPolicy;
  crossSourceOffboardPolicy?: CrossSourceOffboardPolicy;
}

export interface IdpSourceConfig {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  enabled: boolean;
  isPrimary: boolean;
  /** Precedence order (1..1000, lower = higher precedence). */
  priority: number;
  allowedDomains: string[];
  entraTenantId: string;
  entraClientId: string;
  entraIssuerUrl: string;
  gcpClientId: string;
  gcpDomain: string;
  gcpCustomerId: string;
  oidcIssuerUrl: string;
  oidcClientId: string;
  oidcGroupsClaim: string;
  oidcScopes: string;
  oidcAcrValues: string;
  oidcCitizenIdClaim: string;
  /** Optional SAML 2.0 IdP Entity ID (used when provider === 'saml_sso'). */
  samlEntityId?: string | null;
  /** Optional SAML 2.0 IdP Single Sign-On URL (used when provider === 'saml_sso'). */
  samlSsoUrl?: string | null;
  /** Optional SAML 2.0 IdP X.509 signing certificate in PEM format (used when provider === 'saml_sso'). */
  samlCertificatePem?: string | null;
  /** Alias for `samlCertificatePem` (SAML 2.0 IdP X.509 signing certificate in PEM format). */
  samlCertPem?: string | null;
  /** Optional SAML 2.0 IdP metadata XML URL (used when provider === 'saml_sso'). */
  samlMetadataUrl?: string | null;
  /** Opt-in flag allowing IdP-initiated SAML assertions (defaults false for strict SP-initiated InResponseTo checks). */
  samlAllowIdpInitiated?: boolean;
  /** Optional Secret Manager or env-var reference for this IdP source's OIDC client secret. */
  clientSecretRef?: string | null;
  /** Whether SCIM 2.0 push provisioning is enabled for this IdP source. */
  scimEnabled?: boolean;
  /** Computed flag indicating whether a SCIM bearer token hash is stored (never exposes hash). */
  scimTokenConfigured?: boolean;
  allowLocalSelfRegistration: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  unmappedUserPolicy: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId: string | null;
  syncIntervalMinutes: number;
  autoOffboardEnabled: boolean;
  lastVerifiedSsoAt?: string | null;
  lastVerifiedAdminSsoAt?: string | null;
  lastVerifiedAdminSsoEmail?: string | null;
  lastLiveTestAt: string | null;
  lastLiveTestStatus: IdpLiveTestStatus | null;
  lastLiveTestSummary: string | null;
  lastSyncAt: string | null;
  lastSyncMode: string | null;
  lastSyncGroupsDiscovered: number | null;
  lastOffboardSkippedReason: string | null;
  lastSyncFailedAt?: string | null;
  lastSyncError?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Alias for `IdpSourceConfig`. */
export type IdpSource = IdpSourceConfig;

export interface CreateIdpSourceInput {
  sourceId?: string;
  name: string;
  provider: IdpProvider;
  enabled?: boolean;
  isPrimary?: boolean;
  priority?: number;
  allowedDomains?: string[];
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpClientId?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  clientSecretRef?: string | null;
  scimEnabled?: boolean;
  allowLocalSelfRegistration?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  unmappedUserPolicy?: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId?: string | null;
  syncIntervalMinutes?: number;
  autoOffboardEnabled?: boolean;
}

export interface UpdateIdpSourceInput {
  name?: string;
  provider?: IdpProvider;
  enabled?: boolean;
  isPrimary?: boolean;
  priority?: number;
  allowedDomains?: string[];
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpClientId?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  clientSecretRef?: string | null;
  scimEnabled?: boolean;
  allowLocalSelfRegistration?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  unmappedUserPolicy?: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  defaultTeamId?: string | null;
  syncIntervalMinutes?: number;
  autoOffboardEnabled?: boolean;
  lastVerifiedSsoAt?: string | null;
  lastVerifiedAdminSsoAt?: string | null;
  lastVerifiedAdminSsoEmail?: string | null;
  lastLiveTestAt?: string | null;
  lastLiveTestStatus?: IdpLiveTestStatus | null;
  lastLiveTestSummary?: string | null;
}

export interface UserIdentityLink {
  identityId: string;
  userId: string;
  sourceId: string | null;
  sourceName?: string | null;
  idpProvider: IdpProvider;
  idpSubject: string;
  externalEmail: string;
  emailVerified: boolean;
  isAuthoritative: boolean;
  status: UserIdentityLinkStatus;
  lastGroups: string[];
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResolveIdentityConflictInput {
  authoritativeSourceId: string;
  roleOverride?: UserRole;
  teamIdOverride?: string;
  note?: string;
}

export interface IdpGroupMapping {
  mappingId: string;
  sourceId?: string | null;
  idpProvider: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  orgId: string;
  buId: string;
  buName?: string;
  teamId: string;
  teamName?: string;
  assignedRole: UserRole;
  priority: number;
  createdAt?: string;
}

export interface CreateIdpGroupMappingInput {
  sourceId?: string | null;
  idpProvider: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  orgId: string;
  buId: string;
  teamId: string;
  assignedRole?: UserRole;
  priority?: number;
}

export interface UpdateIdpGroupMappingInput {
  sourceId?: string | null;
  idpGroupName?: string;
  buId?: string;
  teamId?: string;
  assignedRole?: UserRole;
  priority?: number;
}

export interface IssuedKey {
  keyId: string;
  userId: string;
  userEmail?: string;
  keyPrefix: string;
  litellmKeyHash: string;
  keyAlias: string;
  authPhase: AuthPhase;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export interface ResolvedUserHierarchy {
  orgId: string;
  buId: string;
  teamId: string;
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
}

export interface IssueKeyInput {
  userId: string;
  alias?: string;
  durationDays?: number;
}

export interface IssueKeyResponse {
  keyId: string;
  apiKey: string;
  keyPrefix: string;
  keyAlias: string;
  authPhase: 'phase1_portal';
  expiresAt: string;
  hierarchy: ResolvedUserHierarchy;
}

export interface TokenExchangeInput {
  oidcToken?: string;
  userId?: string;
  email?: string;
  idpProvider?: IdpProvider;
}

export interface TokenExchangeResponse {
  keyId: string;
  ephemeralKey: string;
  /** Snake-case compatibility alias consumed by `client/loopback_helper/agy_auth_helper.py`. */
  ephemeral_key?: string;
  keyPrefix: string;
  expiresAt: string;
  ttlSeconds: number;
  /** Snake-case compatibility alias consumed by `client/loopback_helper/agy_auth_helper.py`. */
  ttl_seconds?: number;
  authPhase: 'phase2_broker';
  hierarchy: ResolvedUserHierarchy;
}

export interface PortalWhoAmIResponse {
  authenticated: boolean;
  authSource: PortalAuthSource;
  authMethod?: AuthMethod;
  email: string | null;
  user: User | null;
  defaultTeamId: string | null;
  onboardingCompleted: boolean;
  canSelfEnroll: boolean;
}

/** Alias for `PortalWhoAmIResponse`. */
export type WhoAmIResponse = PortalWhoAmIResponse;

export interface SelfEnrollInput {
  email?: string;
  displayName?: string;
  teamId?: string;
}

export interface SelfEnrollResponse {
  user: User;
  policy: BudgetPolicy | null;
  created: boolean;
}

export interface RevokeUserInput {
  reason?: string;
  offboard?: boolean;
}

export interface RevokeUserResponse {
  userId: string;
  email: string;
  status: UserStatus;
  revokedKeysCount: number;
  revokedDevicesCount?: number;
  revokedAdminTokensCount?: number;
  canceledTopupRequestsCount?: number;
  offboardedAt?: string | null;
  revokedAt: string;
  reason: string;
}

export interface IdpSyncPlannedAction {
  email: string;
  action: IdpSyncPlannedActionType;
  fromTeam: string | null;
  toTeam: string | null;
  fromRole: UserRole | null;
  toRole: UserRole | null;
  reason: string;
  sourceId?: string | null;
  sourceName?: string | null;
  matchedRuleCount?: number;
  hasAmbiguousTie?: boolean;
  secondaryTeamIds?: string[];
}

export interface IdpSyncPerSourceResult {
  sourceId: string;
  sourceName: string;
  provider: IdpProvider;
  syncMode: IdpSyncMode;
  groupsDiscovered: number;
  usersCreated: number;
  usersUpdated: number;
  usersOffboarded: number;
  identitiesLinked: number;
  secondaryIdentitiesUnlinked: number;
  conflictsFlagged: number;
  multiGroupMatches?: number;
  priorityTieWarnings?: number;
  warning: string | null;
}

export interface IdpSyncResult {
  provider: IdpProvider;
  syncMode: IdpSyncMode;
  roleManagementMode?: IdpRoleManagementMode;
  syncedAt: string;
  groupsDiscovered: number;
  usersChecked: number;
  usersCreated: number;
  usersUpdated: number;
  usersOffboarded: number;
  keysRevoked: number;
  warning: string | null;
  actionRequired: string | null;
  dryRun?: boolean;
  truncated?: boolean;
  offboardSkippedReason?: string | null;
  plannedCreates?: number;
  plannedUpdates?: number;
  plannedOffboards?: number;
  sourceId?: string | null;
  sourceName?: string | null;
  identitiesLinked?: number;
  secondaryIdentitiesUnlinked?: number;
  conflictsFlagged?: number;
  multiGroupMatches?: number;
  priorityTieWarnings?: number;
  perSourceResults?: IdpSyncPerSourceResult[];
  plannedActions?: IdpSyncPlannedAction[];
}

export interface IdpLiveTestCheck {
  id: string;
  label: string;
  severity: IdpLiveTestSeverity;
  status: IdpLiveTestCheckStatus;
  latencyMs?: number;
  detail: string;
  remediation?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface IdpTestUserResolutionPreview {
  email: string;
  matchedGroups: string[];
  resolvedMappingId: string | null;
  resolvedBuName: string | null;
  resolvedTeamName: string | null;
  resolvedRole: UserRole | null;
  outcome: 'mapped' | 'jit_default_team' | 'denied';
  reason: string;
  matchedRuleCount?: number;
  hasAmbiguousTie?: boolean;
  secondaryTeamIds?: string[];
}

export interface IdpLiveTestResponse extends OnboardingTestIdpResponse {
  overallStatus: IdpLiveTestStatus;
  canApply: boolean;
  testedAt: string;
  totalLatencyMs: number;
  checks: IdpLiveTestCheck[];
  userPreview: IdpTestUserResolutionPreview | null;
}

export interface IdpSourceStatusItem {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  enabled: boolean;
  isPrimary: boolean;
  priority: number;
  allowedDomains: string[];
  tenantOrDomain: string;
  overallStatus: IdpOverallStatus;
  statusHeadline: string;
  remediation: string | null;
  mappedGroupsCount: number;
  linkedUsersCount: number;
  lastLiveTestAt: string | null;
  lastLiveTestStatus: IdpLiveTestStatus | null;
  lastLiveTestSummary: string | null;
  lastVerifiedSsoAt?: string | null;
  lastVerifiedAdminSsoAt?: string | null;
  lastVerifiedAdminSsoEmail?: string | null;
  lastSyncAt: string | null;
  lastSyncMode: string | null;
  lastSyncGroupsDiscovered: number | null;
  lastOffboardSkippedReason: string | null;
  lastSyncFailedAt?: string | null;
  lastSyncError?: string | null;
  autoOffboardEnabled: boolean;
  syncIntervalMinutes: number;
  unmappedUserPolicy: UnmappedUserPolicy;
  scimEnabled?: boolean;
  scimTokenConfigured?: boolean;
}

export interface IdpStatusSummary {
  overallStatus: IdpOverallStatus;
  statusHeadline: string;
  statusDetail: string;
  remediation: string | null;
  authMode: AuthMode;
  authPosture?: AuthPostureMode;
  deploymentProfile: DeploymentProfile;
  activeProvider: IdpProvider;
  primarySourceId: string | null;
  tenantOrDomain: string;
  ssoReady: boolean;
  adminSsoVerified: boolean;
  lastVerifiedAdminSsoAt: string | null;
  lastVerifiedAdminSsoEmail: string | null;
  bootstrapAdminRetired: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  oidcRedirectUri: string;
  controlPlaneServiceAccountEmail: string | null;
  sources: IdpSourceStatusItem[];
  enabledSourceCount: number;
  multiIdpPolicies: {
    accountLinkingPolicy: AccountLinkingPolicy;
    multiIdpConflictPolicy: MultiIdpConflictPolicy;
    crossSourceOffboardPolicy: CrossSourceOffboardPolicy;
  };
  directorySync: {
    mode: string | null;
    lastSyncAt: string | null;
    groupsDiscovered: number;
    mappedGroupsCount: number;
    activeUsersCount: number;
    offboardedUsersCount: number;
    multiSourceUsersCount: number;
    identityConflictCount: number;
    autoOffboardEnabled: boolean;
    syncIntervalMinutes: number;
    lastOffboardSkippedReason: string | null;
    lastSyncFailedAt?: string | null;
    lastSyncError?: string | null;
  };
  lastLiveTest: {
    testedAt: string | null;
    status: IdpLiveTestStatus | null;
    summary: string | null;
  };
  partnerFederation: {
    totalCount: number;
    enabledCount: number;
  };
  roleManagementMode?: IdpRoleManagementMode;
  autoOffboardEnabled?: boolean;
  syncIntervalMinutes?: number;
  nextScheduledSyncAt?: string | null;
  offboardedByIdpCount?: number;
}

export interface StagedIdpGroupMappingInput {
  mappingId?: string;
  sourceId?: string | null;
  idpProvider?: IdpProvider;
  idpGroupId: string;
  idpGroupName?: string;
  orgId?: string;
  buId?: string;
  teamId: string;
  assignedRole?: UserRole;
  priority?: number;
}

export interface IdpTestConnectionInput {
  sourceId?: string | null;
  provider?: IdpProvider;
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  gcpClientId?: string;
  gcpDomain?: string;
  gcpCustomerId?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  clientSecretRef?: string | null;
  scimEnabled?: boolean;
  allowLocalSelfRegistration?: boolean;
  autoOffboardEnabled?: boolean;
  syncIntervalMinutes?: number;
  allowedDomains?: string[];
  unmappedUserPolicy?: UnmappedUserPolicy;
  defaultTeamId?: string | null;
  stagedMappings?: StagedIdpGroupMappingInput[];
  testUserEmail?: string;
  sampleGroups?: string[];
  persistStatus?: boolean;
}

/** Alias for `IdpTestConnectionInput`. */
export type IdpLiveTestInput = IdpTestConnectionInput;

export interface IdpSyncCandidateConfig extends UpdateIdpConfigInput {
  provider?: IdpProvider;
  name?: string;
  enabled?: boolean;
  isPrimary?: boolean;
  priority?: number;
  allowedDomains?: string[];
}

export interface IdpSyncCandidateBody {
  dryRun?: boolean;
  forceOffboard?: boolean;
  sourceId?: string | null;
  candidateConfig?: IdpSyncCandidateConfig;
  candidateMappings?: StagedIdpGroupMappingInput[];
}

/** Append-only audit trail of Control Plane administrative changes. */
export interface AdminAuditEvent {
  auditId: string;
  eventTs: string;
  actorEmail: string;
  /** The person's name, when they have an account. Only in lists of the console. */
  actorName?: string | null;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string;
  summary: string;
  beforeJson?: string | null;
  afterJson?: string | null;
  clientIp?: string | null;
  userAgent?: string | null;
  authSource?: string | null;
  requestId?: string | null;
  buId?: string | null;
}

// ---------------------------------------------------------------------------
// (g) Split-Plane Observability, Overview Stats & Live Gateway Simulation
// ---------------------------------------------------------------------------

export type FinOpsStatusClass = '2xx' | '400' | '403' | '429' | '5xx' | 'errors';

export type FinOpsWorkflowType = 'interactive_ide' | 'ci_agent' | 'background_subagent' | 'api';
export type WorkflowType = FinOpsWorkflowType;

/** Plane A: Metadata-only FinOps & chargeback event (strictly zero prompt/response bodies). */
export interface FinOpsEvent {
  eventId: string;
  requestId: string;
  traceId: string;
  eventTs: string;
  orgId: string;
  buId: string;
  teamId: string;
  userId: string;
  userEmail: string;
  userName?: string | null;
  clientSurface: string;
  requestedModel: string;
  servedModel: string;
  provider: ModelProvider;
  budgetAction: BudgetDecision;
  triggeredScope: EnforcementScope | null;
  wasDowngraded: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  costMicroUsd: number;
  estimatedUsd: number;
  cacheSavingsUsd: number;
  latencyMs: number;
  httpStatus: number;
  authMethod?: string | null;
  errorCode?: string | null;
  ttftMs?: number | null;
  budgetCheckMs?: number | null;
  modelArmorMs?: number | null;
  toolCallCount?: number | null;
  toolNames?: string[];
  declaredToolCount?: number | null;
  toolSchemaEstTokens?: number | null;
  repoSlug?: string | null;
  projectTag?: string | null;
  workflowType?: FinOpsWorkflowType | null;
  conversationId?: string | null;
  /** Reasoning effort the Gateway used, or null when unknown. */
  effort?: string | null;
  /** True when fallback/unpriced estimation rates were used for this event. */
  hasFallbackPricing?: boolean;
}

export type SocTriageStatus = 'open' | 'investigating' | 'resolved' | 'false_positive';

export interface SocCaseTriage {
  auditId: string;
  triageStatus: SocTriageStatus;
  assigneeEmail: string | null;
  resolutionNote: string | null;
  ticketUrl: string | null;
  updatedBy: string;
  updatedAt: string;
}

export interface UpsertSocCaseTriageInput {
  triageStatus: SocTriageStatus;
  assigneeEmail?: string | null;
  resolutionNote?: string | null;
  ticketUrl?: string | null;
  updatedBy?: string;
}

export type UpsertSocTriageInput = UpsertSocCaseTriageInput;

export type FinOpsAnomalyType = 'daily_spike' | 'hourly_runaway';

export type FinOpsAnomalySeverity = 'warning' | 'critical';

export type FinOpsAnomalyStatus = 'open' | 'acked' | 'resolved' | 'false_positive';

export interface FinOpsAnomaly {
  anomalyId: string;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  anomalyType: FinOpsAnomalyType;
  severity: FinOpsAnomalySeverity;
  observedUsd: number;
  baselineUsd: number;
  zScore: number;
  status: FinOpsAnomalyStatus;
  detailJson: string | null;
  detectedAt: string;
  updatedBy: string | null;
  updatedAt: string;
}

export interface UpsertFinOpsAnomalyInput {
  anomalyId: string;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  anomalyType: FinOpsAnomalyType;
  severity: FinOpsAnomalySeverity;
  observedUsd: number;
  baselineUsd: number;
  zScore: number;
  status?: FinOpsAnomalyStatus;
  detailJson?: string | null;
  detectedAt?: string;
  updatedBy?: string | null;
}

export interface UpdateFinOpsAnomalyStatusInput {
  status: FinOpsAnomalyStatus;
  updatedBy?: string;
}

export interface UpdateFinOpsAnomalyPatch {
  scopeName?: string;
  severity?: FinOpsAnomalySeverity;
  observedUsd?: number;
  baselineUsd?: number;
  zScore?: number;
  status?: FinOpsAnomalyStatus;
  detailJson?: string | null;
  detectedAt?: string;
  updatedBy?: string | null;
  updatedAt?: string;
}

export type ServiceAccountStatus = 'active' | 'revoked';

export interface ServiceAccount {
  saId: string;
  name: string;
  description: string | null;
  ownerUserId: string | null;
  orgId: string;
  buId: string;
  teamId: string;
  wifIssuer: string;
  wifSubjectPattern: string;
  /** Expected OIDC `aud` claim validated during WIF workload exchange (null/omitted defaults to Control Plane origin). */
  wifAudience?: string | null;
  allowedCidrs: string[];
  allowedModelIds: string[] | null;
  monthlyUsdLimit: number;
  status: ServiceAccountStatus;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateServiceAccountInput {
  saId?: string;
  name: string;
  description?: string | null;
  ownerUserId?: string | null;
  orgId: string;
  buId: string;
  teamId: string;
  wifIssuer: string;
  wifSubjectPattern: string;
  wifAudience?: string | null;
  allowedCidrs?: string[];
  allowedModelIds?: string[] | null;
  monthlyUsdLimit: number;
  expiresAt?: string | null;
}

export interface UpdateServiceAccountInput {
  name?: string;
  description?: string | null;
  ownerUserId?: string | null;
  buId?: string;
  teamId?: string;
  wifIssuer?: string;
  wifSubjectPattern?: string;
  wifAudience?: string | null;
  allowedCidrs?: string[];
  allowedModelIds?: string[] | null;
  monthlyUsdLimit?: number;
  status?: ServiceAccountStatus;
  expiresAt?: string | null;
}

/** Plane B: SOC prompt & response audit record (CMEK restricted, Model Armor SDP redacted). */
export interface SocAuditEvent {
  auditId: string;
  requestId: string;
  traceId: string;
  eventTs: string;
  userEmail: string;
  buId: string;
  teamId: string;
  servedModel: string;
  modelArmorVerdict: ModelArmorVerdict;
  detectedFindings: string[];
  redactedPromptJson: string;
  redactedResponseText: string;
  clientIpHash: string | null;
  triage?: SocCaseTriage | null;
  /** The person's name, when they have an account. Only in lists and details of the console. */
  userName?: string | null;
  /** True when generated by the policy simulator or another admin test call. */
  isTest?: boolean;
  /** True when generated by an automated evaluation run. */
  isEval?: boolean;
  /** Email of the admin or actor who triggered a test/simulator call. */
  testActorEmail?: string | null;
}

/** OpenTelemetry waterfall span for gateway request tracing. */
export interface TraceSpan {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  name: string;
  service: string;
  startOffsetMs: number;
  durationMs: number;
  status: TraceSpanStatus;
  attributes: Record<string, string | number | boolean>;
}

export interface TraceDetailResponse {
  traceId: string;
  requestId: string;
  totalDurationMs: number;
  spans: TraceSpan[];
  cloudTraceUrl?: string | null;
  cloudLoggingUrl?: string | null;
  source?: 'cloud_trace' | 'bigquery_measured' | 'bigquery_estimated' | 'bigquery' | 'sql';
}

export interface AdminKeyRecord {
  keyId: string;
  userId: string;
  userEmail: string;
  userDisplayName: string;
  userStatus: UserStatus;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  keyPrefix: string;
  keyAlias: string;
  authPhase: AuthPhase;
  status: 'active' | 'expiring_soon' | 'expired' | 'revoked';
  daysRemaining: number | null;
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface PaginatedKeysResponse {
  generatedAt: string;
  items: AdminKeyRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: {
    activeCount: number;
    expiringWithin7dCount: number;
    phase1ActiveCount: number;
    phase2ActiveCount: number;
    revokedCount: number;
  };
}

export interface ComponentHealthCheck {
  id:
    | 'postgres'
    | 'redis'
    | 'gateway'
    | 'bigquery_finops'
    | 'bigquery_soc'
    | 'cloud_trace'
    | 'idp_sync'
    | 'provider_credentials'
    | 'model_armor'
    | 'scheduled_checks'
    | 'alert_delivery';
  label: string;
  /** `needs_access`: the console may not read this status. It says nothing about the service itself. */
  status: 'healthy' | 'degraded' | 'unconfigured' | 'down' | 'needs_access';
  latencyMs: number | null;
  detail: string;
  /** The role the console's service account is missing, when the status is `needs_access`. */
  missingRole?: { role: string; name: string };
  /**
   * Whether the gateway's own checks worked in the last 24 hours. Null when there is nothing to
   * tell it from. Only for `model_armor`.
   */
  workedLast24h?: boolean | null;
}

export interface GatewaySloSummary {
  windowHours: number;
  totalRequests: number;
  successCount: number;
  successRatePct: number;
  error5xxCount: number;
  budgetBlock429Count: number;
  policyBlock403Count: number;
  modelArmorBlock400Count: number;
  downgradeCount: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgBudgetCheckMs: number | null;
  avgModelArmorMs: number | null;
  authMethodCounts: Record<string, number>;
}

export interface OpsHealthSummaryResponse {
  generatedAt: string;
  overallStatus: 'healthy' | 'degraded' | 'down';
  components: ComponentHealthCheck[];
  slo24h: GatewaySloSummary;
  workstationAuth: {
    mtlsEnabled: boolean;
    allowPhase1StaticKeys: boolean;
    activePhase1Keys: number;
    expiringWithin7dKeys: number;
    activeLoopbackKeys: number;
    activeEnrolledDevices?: number;
  };
  lastIdpSyncAt: string | null;
  expiringCredentials?: ExpiringCredentialAlert[];
}

export type SystemHealthSummary = OpsHealthSummaryResponse;

export type BudgetCounterSnapshotScopeType =
  | 'user_daily'
  | 'user_monthly'
  | 'team_monthly'
  | 'bu_monthly'
  | 'org_monthly';

export interface BudgetCounterSnapshotEntry {
  redisKey: string;
  scopeType: BudgetCounterSnapshotScopeType;
  scopeId: string;
  periodKey: string;
  spendMicroUsd: number;
  updatedAt: string;
}

export interface BudgetAlertEvent {
  alertId: string;
  eventTs: string;
  scopeType: EnforcementScope;
  scopeId: string;
  scopeName: string;
  thresholdPct: number;
  actualPct: number;
  spendUsd: number;
  effectiveLimitUsd: number;
  requestedModel: string;
  actionTaken: AlertActionTaken;
  userEmail: string | null;
  acknowledged: boolean;
  /** ISO-8601 timestamp when this personal alert was included in a daily summary digest, or null. */
  digestSentAt?: string | null;
}

export type AlertChannelDeliveryStatus = 'sent' | 'failed';

export interface AlertChannelDeliveryEntry {
  status: AlertChannelDeliveryStatus;
  updatedAt: string;
  error?: string;
}

export type AlertChannelDeliveryMap = Record<string, AlertChannelDeliveryEntry>;

export interface AlertChannelHealthSummary {
  channel: string;
  lastStatus: AlertChannelDeliveryStatus;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  /** Count of alerts in the lookback window whose latest delivery attempt on this channel is `failed`. */
  recentFailureCount: number;
  /** Count of alerts in the lookback window whose latest delivery attempt on this channel is `sent`. */
  recentSuccessCount: number;
}

export interface DailySpendPoint {
  date: string;
  firstPartyUsd: number;
  thirdPartyUsd: number;
  cacheSavingsUsd: number;
  totalUsd: number;
  requestCount: number;
}

export interface ModelSpendBreakdown {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  isFirstParty: boolean;
  requestCount: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  spendUsd: number;
  sharePct: number;
}

export interface BillingReconciliationRow {
  usageDate: string;
  gatewayEstimatedUsd: number;
  gcpBilledNetUsd: number | null;
  varianceUsd: number | null;
  variancePct: number | null;
  status: ReconciliationStatus;
}

export interface OverviewKpis {
  monthlySpendUsd: number;
  orgMonthlyLimitUsd: number;
  orgMonthlyUncapped?: boolean;
  orgUtilizationPct: number;
  activeDowngradesCount: number;
  activeBlocksCount: number;
  nearCapCount?: number;
  pendingTopupsCount: number;
  cacheSavingsUsd: number;
  cacheHitRatePct: number;
  totalRequestsMonth: number;
  reconciliationStatus: ReconciliationStatus;
  reconciliationDriftPct: number;
  reconciliationDriftPctSigned?: number | null;
  reconciliationError?: string | null;
  projectedMonthEndUsd?: number;
  projectedDowngradeDate?: string | null;
  projectedHardStopDate?: string | null;
  blockedCount?: number;
  maskedCount?: number;
}

export interface HourlyDemandPoint {
  hour: number;
  requests: number;
  usd: number;
  tokens: number;
  isOfficeHour: boolean;
}

export interface SpendDistributionBucket {
  id: string;
  label: string;
  minUsd: number;
  maxUsd: number | null;
  userCount: number;
  sharePct: number;
  isPeak: boolean;
}

export interface AdoptionFunnelStage {
  id: 'provisioned' | 'active' | 'cached' | 'guardrailed';
  label: string;
  count: number;
  sharePct: number;
}

export interface PreviousPeriodDailyPoint {
  date: string;
  totalUsd: number;
  requestCount: number;
  totalTokens: number;
}

export interface PreviousPeriodSummary {
  spendUsd: number;
  requestCount: number;
  cacheSavingsUsd: number;
  activeUsers: number;
  avgSpendPerUserUsd: number;
  dailySeries: PreviousPeriodDailyPoint[];
}

export interface RankedScopeSummary {
  scopeType: 'bu' | 'team' | 'user';
  scopeId: string;
  name: string;
  subtitle: string | null;
  spendUsd: number;
  mtdSpendUsd?: number;
  windowSpendUsd?: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  utilizationPct: number;
  status: BudgetStatus;
  userCount: number;
  requestCount: number;
}

export interface PaginatedUsersQuery {
  q?: string;
  buId?: string;
  teamId?: string;
  role?: UserRole;
  userStatus?: UserStatus;
  budgetStatus?: BudgetStatus;
  idpProvider?: IdpProvider;
  sourceId?: string;
  hasConflict?: boolean;
  sortBy?:
    | 'spend_desc'
    | 'utilization_desc'
    | 'requests_desc'
    | 'name_asc'
    | 'role_asc'
    | 'offboarded_desc';
  page?: number;
  pageSize?: number;
}

export interface PaginatedUsersFacets {
  total: number;
  active: number;
  suspended: number;
  offboarded: number;
  healthy: number;
  alert: number;
  downgraded: number;
  blocked: number;
  /** Optional server-computed directory breakdown facets for 1,000+ user charts */
  conflictCount?: number;
  customCapCount?: number;
  mfaEnrolledCount?: number;
  byRole?: Record<string, number>;
  byProvider?: Record<string, number>;
  byBu?: Array<{ buId: string; buName: string; activeCount: number; totalCount: number }>;
}

export interface PaginatedUsersResponse {
  billingMonth: string;
  generatedAt: string;
  items: Array<UserNode & { buName: string; teamName: string }>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  facets: PaginatedUsersFacets;
}

export interface OverviewStats {
  billingMonth: string;
  generatedAt: string;
  range?: UsageTimeRange;
  timezone?: string;
  effectiveScope?: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    clamped?: boolean;
  };
  archivedTeamsSpendUsd?: number;
  billingModel?: 'vertex_payg';
  activeSource?: TelemetrySourceId;
  sourceHealth?: TelemetrySourceHealth[];
  customVsLitellmDriftPct?: number | null;
  kpis: OverviewKpis;
  dailySeries: DailySpendPoint[];
  modelBreakdown: ModelSpendBreakdown[];
  reconciliationRows: BillingReconciliationRow[];
  recentAlerts: BudgetAlertEvent[];
  pendingTopups: TopUpRequest[];
  previousPeriod?: PreviousPeriodSummary;
  hourlySeries?: HourlyDemandPoint[];
  userSpendDistribution?: SpendDistributionBucket[];
  adoptionFunnel?: AdoptionFunnelStage[];
  topBusinessUnits?: RankedScopeSummary[];
  topTeams?: RankedScopeSummary[];
  topUsers?: RankedScopeSummary[];
  surfaceBreakdown?: SurfaceUsageRow[];
  tokenMixSummary?: TokenCostBreakdown;
  medianSpendPerActiveUserUsd?: number;
  velocity?: TokenVelocitySummary;
  activityHeatmap?: ActivityHeatmapDay[];
  engagement?: ActivityEngagementSummary;
  dailyLedger?: DailyLedgerRow[];
  authMethodBreakdown?: AuthMethodBreakdownRow[];
  /** True when one or more aggregated usage/cost rows relied on fallback pricing rates. */
  hasFallbackPricing?: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
}

export interface ScopeCheckSnapshot {
  scope: EnforcementScope;
  scopeId: string;
  scopeName: string;
  spendBeforeUsd: number;
  spendAfterUsd: number;
  effectiveLimitUsd: number;
  pctBefore: number;
  pctAfter: number;
  status: BudgetStatus;
}

export interface GatewaySimulateDeclaredTool {
  name: string;
  mcpServer?: string;
}

export interface GatewaySimulateRequest {
  userId: string;
  apiKey?: string;
  modelId: string;
  prompt: string;
  simulatedInputTokens?: number;
  simulatedCachedTokens?: number;
  simulatedOutputTokens?: number;
  simulatedThinkingTokens?: number;
  maxOutputTokens?: number;
  declaredTools?: GatewaySimulateDeclaredTool[];
  clientSurface?: string;
  stream?: boolean;
}

export interface GatewaySimulateResult {
  executionMode?: ExecutionMode;
  requestId: string;
  traceId: string;
  httpStatus: number;
  budgetAction: BudgetDecision;
  triggeredScope: EnforcementScope | null;
  requestedModel: string;
  servedModel: string;
  wasDowngraded: boolean;
  responseHeaders: Record<string, string>;
  modelArmorVerdict: ModelArmorVerdict;
  detectedFindings: string[];
  redactedPrompt: string;
  responseText: string;
  errorMessage: string | null;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    costMicroUsd: number;
    estimatedUsd: number;
    cacheSavingsUsd: number;
  };
  latencyMs: number;
  scopes: ScopeCheckSnapshot[];
  alertsEmitted: BudgetAlertEvent[];
  spans: TraceSpan[];
}

export interface ModelLiveTestInput {
  prompt?: string;
  maxOutputTokens?: number;
}

export interface ModelLiveTestResponse {
  ok: boolean;
  executionMode: ExecutionMode;
  modelId: string;
  requestedModel: string;
  servedModel: string;
  responseText: string;
  latencyMs: number;
  httpStatus: number;
  budgetAction: BudgetDecision;
  modelArmorVerdict: ModelArmorVerdict;
  detectedFindings: string[];
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    costMicroUsd: number;
    estimatedUsd: number;
    cacheSavingsUsd: number;
  };
  error?: string | null;
  errorCode?: string | null;
  remediation?: string | null;
}

export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: unknown;
}

// ---------------------------------------------------------------------------
// (h) Starter Bootstrap, Capabilities, Session Auth & First-Time Onboarding
// ---------------------------------------------------------------------------

export interface BootstrapTeamSpec {
  teamId: string;
  name: string;
  managerEmail?: string;
  monthlyUsdLimit: number;
}

export interface BootstrapBusinessUnitSpec {
  buId: string;
  name: string;
  costCenter?: string | null;
  buAdminEmail?: string | null;
  monthlyUsdLimit: number;
  teams: BootstrapTeamSpec[];
}

export interface BootstrapDefaultUserPolicy {
  monthlyUsdLimit: number;
  monthlyUncapped?: boolean;
  dailyUsdLimit: number | null;
  alertPct1: number;
  alertPct2: number;
  downgradePct: number;
  hardStopPct: number;
}

export interface BootstrapInitialAdmin {
  email: string;
  displayName?: string;
  teamId?: string;
  role?: UserRole;
  monthlyUsdLimit?: number;
  monthlyUncapped?: boolean;
  dailyUsdLimit?: number | null;
}

export interface BootstrapIdpConfig {
  activeProvider?: IdpProvider;
  gcpDomain?: string;
  gcpCustomerId?: string;
  gcpClientId?: string;
  entraTenantId?: string;
  entraClientId?: string;
  entraIssuerUrl?: string;
  oidcIssuerUrl?: string;
  oidcClientId?: string;
  oidcGroupsClaim?: string;
  oidcScopes?: string;
  oidcAcrValues?: string;
  oidcCitizenIdClaim?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
  unmappedUserPolicy?: UnmappedUserPolicy;
  defaultTeamId?: string | null;
  allowLocalSelfRegistration?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  autoOffboardEnabled?: boolean;
}

export interface BootstrapRoleMapping {
  idpProvider?: IdpProvider;
  idpGroupId: string;
  idpGroupName: string;
  teamId: string;
  assignedRole?: UserRole;
  priority?: number;
}

export interface BootstrapConfig {
  organization: {
    orgId: string;
    name: string;
    costCenter?: string | null;
    monthlyUsdLimit: number;
  };
  businessUnits: BootstrapBusinessUnitSpec[];
  defaultUserPolicy: BootstrapDefaultUserPolicy;
  idp?: BootstrapIdpConfig;
  roleMappings?: BootstrapRoleMapping[];
  initialAdmins: BootstrapInitialAdmin[];
}

export interface EnabledOidcSourceSummary {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  isPrimary: boolean;
  allowedDomains?: string[];
}

export interface EnabledSsoSourceSummary {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  protocol: 'oidc' | 'saml';
  isPrimary: boolean;
  startUrl: string;
  allowedDomains?: string[];
}

export interface OpsCapabilities {
  authMode: AuthMode;
  authPosture?: AuthPostureMode;
  seedMode: SeedMode;
  enableGatewaySimulator: boolean;
  liveGatewayConnected: boolean;
  telemetrySource: 'bigquery' | 'sql';
  socViewerEnabled: boolean;
  billingExportConfigured: boolean;
  selfServeInviteRequired: boolean;
  selfServeAllowedDomains?: string[];
  onboardingCompleted: boolean;
  activeIdpProvider: IdpProvider;
  oidcSsoReady: boolean;
  oidcProviderLabel: string;
  unmappedUserPolicy: UnmappedUserPolicy;
  roleManagementMode?: IdpRoleManagementMode;
  allowLocalSelfRegistration: boolean;
  bootstrapAdminRetired: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  allowBootstrapRecovery?: boolean;
  controlPlaneServiceAccountEmail?: string | null;
  /** Resolved GCP Project ID hosting Vertex AI PAYG / BigQuery telemetry (if configured). */
  gcpProjectId?: string | null;
  /** True when Source 3 (Direct Vertex AI PAYG Request-Response or Audit Sink BigQuery table) is configured. */
  directVertexPaygConfigured?: boolean;
  /** Billing model enforced across all telemetry sources (strictly Consumption Pay-As-You-Go). */
  billingModel?: 'vertex_payg';
  /** True when Phase 1 self-serve static virtual keys (Testing / POC Only) are enabled. */
  allowPhase1StaticKeys?: boolean;
  /** True when LiteLLM encrypted vault storage for external provider API keys is permitted by Org Admin policy. */
  allowManagedVaultApiKeys?: boolean;
  /** True when private VPC / RFC1918 / .internal custom model endpoints are permitted by Org Admin policy. */
  allowPrivateVpcEndpoints?: boolean;
  /** Optional allowlist of private hostnames / wildcards / IP-CIDRs permitted for private VPC endpoints. */
  allowedPrivateEndpointHosts?: string[];
  /** True when Gateway mTLS workstation certificate proxy headers are trusted. */
  mtlsEnabled?: boolean;
  /** Number of currently active (non-revoked, non-expired) Phase 1 static keys across the org. */
  activePhase1KeyCount?: number;
  /** Number of currently active enrolled laptops/workstations across the org. */
  activeEnrolledDeviceCount?: number;
  /** Default IANA timezone used by the organization for reporting windows and daily resets. */
  orgTimeZone?: string;
  /** Active deployment profile (`enterprise` | `government_citizen`). */
  deploymentProfile?: DeploymentProfile;
  /** True when the Zero-Key-Exposure ES256 + DPoP broker is enabled. */
  zeroExposureBrokerEnabled?: boolean;
  /** Public base URL for broker endpoints (Gateway IAP relay or Control Plane). */
  brokerPublicUrl?: string;
  /** Public base URL for cross-OS setup scripts and agy-connect downloads. */
  setupBaseUrl?: string;
  /** Maximum active enrolled devices permitted per user. */
  maxDevicesPerUser?: number;
  /** Default broker access token TTL in seconds. */
  brokerAccessTokenTtlSeconds?: number;
  /** True when prebuilt `agy-connect` client binaries are present in clientDownloadsDir. */
  agyConnectBinariesAvailable?: boolean;
  distIdeExtensionEnabled?: boolean;
  distDesktopInstallerEnabled?: boolean;
  distMdmKitsEnabled?: boolean;
  distBrowserWorkspaceEnabled?: boolean;
  distTerminalAgentEnabled?: boolean;
  allowPipeToShellInstallers?: boolean;
  /** False when an admin turned GitHub Copilot off. Omitted means on. */
  copilotEnabled?: boolean;
  /** Optional default model ID configured for GitHub Copilot (`null` = unset). */
  copilotDefaultModelId?: string | null;
  /** Optional small-task model ID configured for GitHub Copilot (`null` = cleared). */
  copilotSmallTaskModelId?: string | null;
  /** True when an admin turned Claude Code on. Omitted or false means off. */
  claudeCodeEnabled?: boolean;
  /** Optional default model ID configured for Claude Code (`null` = unset). */
  claudeCodeDefaultModelId?: string | null;
  /** Optional small-task model ID configured for Claude Code (`null` = unset). */
  claudeCodeSmallTaskModelId?: string | null;
  /** Optional Opus-tier model ID configured for Claude Code (`null` = unset). */
  claudeCodeOpusModelId?: string | null;
  /** Optional Sonnet-tier model ID configured for Claude Code (`null` = unset). */
  claudeCodeSonnetModelId?: string | null;
  /** True when an admin disabled non-essential outbound traffic for Claude Code. */
  claudeCodeDisableNonessentialTraffic?: boolean;
  /** True when an admin turned OpenAI Codex on. Omitted or false means off. */
  codexEnabled?: boolean;
  /** Optional default model ID configured for OpenAI Codex (`null` = unset). */
  codexDefaultModelId?: string | null;
  /** Optional default reasoning effort configured for OpenAI Codex (`null` = unset). */
  codexReasoningEffort?: CodexReasoningEffort | null;
  primaryDistributionChannel?: PrimaryDistributionChannel;
  extensionPublisherId?: string;
  extensionMarketplaceUrl?: string | null;
  officialDownloadDomain?: string | null;
  hostedCloudIdeUrl?: string | null;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  billingCycleStartDay?: number;
  deployedPromptAuditRetentionDays?: number;
  enabledOidcSources?: EnabledOidcSourceSummary[];
  /** Unified enabled OIDC + SAML 2.0 SSO sources with ready-to-use `startUrl`. */
  enabledSsoSources?: EnabledSsoSourceSummary[];
  /** How alert and report emails leave the platform. `none` means no email is sent. */
  emailTransport?: EmailTransport;
  /** SCIM address an outside identity provider can reach. Null when no outside caller can get through. */
  scimBaseUrl?: string | null;
  /** True when Google IAP sits in front of the Control Plane, so callers without a Google identity are stopped first. */
  iapProtected?: boolean;
  /** True when /models streamlines to Vertex AI Model Garden (MaaS) only by default (hiding external keys & dedicated endpoints). */
  modelGardenMaasOnly?: boolean;
  /** True when the Control Plane is configured to perform 1-click Vertex AI Model Garden enablement calls. */
  canEnableModelGardenModels?: boolean;
}

export interface RevokePhase1KeysResponse {
  revokedCount: number;
  litellmRevokedCount: number;
  revokedAt: string;
  allowPhase1StaticKeys: boolean;
}

export type MdmConfigProfile = 'mtls' | 'phase1' | 'phase2' | 'direct_paygo';

export type WorkstationOs = 'macos' | 'linux' | 'windows';

export type DirectPaygoLocation = 'global' | 'us' | 'eu';

export interface OnboardingState {
  completed: boolean;
  currentStep: number;
  stepsCompleted: Record<string, boolean>;
  completedBy: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface PublicTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
}

export interface AuthRegisterInput {
  email: string;
  displayName: string;
  password: string;
  teamId: string;
  inviteCode?: string;
}

export interface AuthLoginInput {
  email: string;
  password: string;
  totpCode?: string;
  recoveryCode?: string;
}

export interface AuthSessionResponse {
  authenticated: true;
  user: User;
  onboardingCompleted: boolean;
  authMethod?: AuthMethod;
}

export interface MfaSetupResponse {
  secretBase32: string;
  otpauthUri: string;
  mfaEnabled: boolean;
  recoveryCodes?: string[];
}

export type MfaEnrollResponse = MfaSetupResponse;

export interface MfaVerifyResponse {
  mfaEnabled: boolean;
  recoveryCodes?: string[];
}

export interface AuthLoginMethodProvider {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  protocol: AuthLoginMethodProtocol;
  isPrimary: boolean;
  startUrl: string;
  domainCount: number;
}

export interface PublicLoginMethodsResponse {
  authPosture: AuthPostureMode;
  localAuthEnabled: boolean;
  allowSelfRegistration: boolean;
  onboardingCompleted: boolean;
  autoRedirectSso: boolean;
  iapProtected: boolean;
  breakGlassAvailable: boolean;
  hrdEnabled: boolean;
  providers: AuthLoginMethodProvider[];
  deviceFlowSupported: boolean;
}

export interface AuthDiscoverInput {
  email: string;
}

export interface AuthDiscoverResponse {
  strategy: AuthDiscoverStrategy;
  provider?: AuthLoginMethodProvider;
}

export interface AuthPostureBlocker {
  code: string;
  message: string;
  severity?: 'error' | 'warning';
}

export interface VerifiedAdminSsoSourceSummary {
  sourceId: string;
  name: string;
  provider: IdpProvider;
  verifiedAt: string;
  verifiedEmail?: string | null;
}

export interface UnlinkedLocalUserSample {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
}

export interface AuthPostureReadinessResponse {
  currentPosture: AuthPostureMode;
  localAuthEnabled: boolean;
  autoRedirectSso: boolean;
  requireAdminMfa?: boolean;
  canDisableLocalAuth: boolean;
  blockers: AuthPostureBlocker[];
  verifiedAdminSsoSources: VerifiedAdminSsoSourceSummary[];
  unlinkedLocalUsersCount: number;
  unlinkedLocalUsersSample: UnlinkedLocalUserSample[];
  unlinkedLocalDeviceCount: number;
  breakGlassConfigured: boolean;
  enabledExternalSourceCount: number;
}

export interface UpdateAuthPostureInput {
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
}

export interface RolePermissionEntry {
  role: UserRole;
  label: string;
  description: string;
  permissions: {
    viewOverview: boolean;
    manageHierarchy: boolean;
    manageBudgets: boolean;
    approveTopups: boolean;
    manageModelsAndOps: boolean;
    manageIdentityAndOnboarding: boolean;
    viewFinopsLogs: boolean;
    viewSocAuditLogs: boolean;
    useDeveloperPortal: boolean;
  };
}

export type AuthPosture = 'standalone_local' | 'hybrid' | 'idp_enforced';

export interface RolesMatrixResponse {
  authPosture: AuthPosture;
  roleManagementMode: IdpRoleManagementMode;
  activeProvider: IdpProvider;
  autoOffboardEnabled: boolean;
  syncIntervalMinutes: number;
  currentUserRole: UserRole;
  scopeLabel: string;
  roles: Array<RolePermissionMatrixEntry & { activeUserCount: number; mappedGroupCount: number }>;
  segregationOfDuties: Array<{ id: string; title: string; description: string }>;
}

export interface OnboardingHierarchySummary {
  organization: {
    orgId: string;
    name: string;
    costCenter: string | null;
    monthlyUsdLimit: number;
  } | null;
  businessUnits: Array<{
    buId: string;
    name: string;
    costCenter: string | null;
    monthlyUsdLimit: number;
  }>;
  teams: Array<{
    teamId: string;
    buId: string;
    buName: string;
    name: string;
    managerEmail: string;
    monthlyUsdLimit: number;
  }>;
  userCount: number;
  activeUserCount?: number;
  offboardedUserCount?: number;
  users: User[];
}

export interface OnboardingStatusResponse {
  completed: boolean;
  onboardingState?: OnboardingState;
  idpConfig?: IdpConfig;
  mappings?: IdpGroupMapping[];
  hierarchySummary?: OnboardingHierarchySummary;
  opsSettings?: OpsSettings;
  capabilities?: OpsCapabilities;
  rolePermissionsMatrix?: RolePermissionEntry[];
}

export interface OnboardingTestIdpResponse {
  ok: boolean;
  provider: IdpProvider;
  sourceId?: string | null;
  issuer?: string;
  jwksUri?: string;
  message: string;
  discoveredGroups?: DiscoveredIdpGroup[];
  directorySyncMode?: IdpSyncMode;
  directorySyncMessage?: string;
  controlPlaneServiceAccountEmail?: string | null;
  overallStatus?: IdpLiveTestStatus;
  canApply?: boolean;
  testedAt?: string;
  totalLatencyMs?: number;
  checks?: IdpLiveTestCheck[];
  userPreview?: IdpTestUserResolutionPreview | null;
}

export interface OnboardingCompleteInput {
  retireBootstrapAdmin?: boolean;
  localAuthEnabled?: boolean;
  autoRedirectSso?: boolean;
  requireAdminMfa?: boolean;
  allowPhase1StaticKeys?: boolean;
  gatewayPublicHost?: string;
  newAdminPassword?: string;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCertificatePem?: string | null;
  samlCertPem?: string | null;
  samlMetadataUrl?: string | null;
  samlAllowIdpInitiated?: boolean;
}

export interface OnboardingTestBillingResponse {
  ok: boolean;
  tableFqn: string;
  rowCountSampled?: number;
  message: string;
}

// ---------------------------------------------------------------------------
// (i) Scope-Filtered FinOps Token & Cost Analytics
// ---------------------------------------------------------------------------

export type UsageTimeRange =
  | '1d'
  | '7d'
  | '14d'
  | '30d'
  | '90d'
  | 'mtd'
  | 'last_month'
  | 'qtd'
  | 'ytd'
  | '12m'
  | 'custom';

export interface TokenCostBreakdown {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  totalUsd: number;
  cacheHitRatePct: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
}

export interface DailyUsagePoint {
  date: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  totalUsd: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
  requestCount: number;
}

export interface ModelUsageRow extends TokenCostBreakdown {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  isFirstParty: boolean;
  requestCount: number;
  sharePct: number;
}

export interface ScopeUsageRow extends TokenCostBreakdown {
  scopeType: ScopeType | 'surface';
  scopeId: string;
  scopeName: string;
  subtitle?: string | null;
  costCenter?: string | null;
  requestCount: number;
  downgradedCount: number;
  blockedCount: number;
  effectiveLimitUsd: number | null;
  monthlyUncapped?: boolean;
  utilizationPct: number | null;
  avgCostPerRequestUsd: number;
  tpmLimit?: number | null;
  rpmLimit?: number | null;
  maxParallelRequests?: number | null;
  /** Management adoption & ROI rollup fields (populated for BU and Team rows). */
  provisionedUsersCount?: number;
  activeUsersCount?: number;
  adoptionRatePct?: number;
  avgSpendPerActiveUserUsd?: number;
  paygVsSeatsSavingsUsd?: number | null;
}

export interface SurfaceUsageRow {
  clientSurface: string;
  requestCount: number;
  totalTokens: number;
  totalUsd: number;
  sharePct: number;
}

export interface StatisticalForecast {
  p10EomUsd: number;
  p50EomUsd: number;
  p90EomUsd: number;
  exhaustionProbabilityPct: number;
  weekdayAvgUsd: number;
  weekendAvgUsd: number;
}

export interface SpendForecast {
  billingMonth: string;
  daysElapsed: number;
  daysInMonth: number;
  mtdSpendUsd: number;
  effectiveBudgetUsd: number | null;
  monthlyUncapped?: boolean;
  avgDailyBurnUsd: number;
  /** The single month-end forecast shown everywhere. Equals `p50EomUsd`; the likely range is `p10EomUsd` to `p90EomUsd`. */
  projectedEomUsd: number;
  projectedEomPct: number | null;
  projectedDowngradeDate: string | null;
  projectedHardStopDate: string | null;
  todaySpendUsd: number;
  rolling7dAvgUsd: number;
  anomalyRatio: number;
  anomalyDetected: boolean;
  p10EomUsd?: number;
  p50EomUsd?: number;
  p90EomUsd?: number;
  exhaustionProbabilityPct?: number;
  weekdayAvgUsd?: number;
  weekendAvgUsd?: number;
}

export interface LiteLlmNativeSyncSummary {
  connected: boolean;
  syncedTeamsCount: number;
  litellmSpendUsd: number | null;
  litellmPromptTokens: number | null;
  litellmCompletionTokens: number | null;
  litellmCacheReadTokens: number | null;
  litellmCacheSavingsUsd: number | null;
  litellmRequests: number | null;
}

export interface TelemetrySourceHealth {
  source: ConcreteTelemetrySourceId;
  label: string;
  shortLabel: string;
  billingModel: 'vertex_payg';
  status: 'live' | 'not_configured' | 'degraded';
  requests: number;
  totalTokens: number;
  spendUsd: number;
  lastEventAt: string | null;
  note?: string | null;
}

export interface TokenVelocityModelSpeed {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  outputTokPerSec: number;
  totalTokPerMin: number;
  requests: number;
  timedTokens: number;
}

export interface TokenVelocitySummary {
  outputTokPerSec: number;
  totalTokPerMin: number;
  timedRequests: number;
  timedOutputTokens: number;
  timedTokens: number;
  timedDurationMs: number;
  sparkline: Array<{
    label: string;
    outputTokPerSec: number;
    totalTokPerMin: number;
    tokens: number;
  }>;
  topModels: TokenVelocityModelSpeed[];
}

export interface ActivityHeatmapDay {
  date: string;
  tokens: number;
  costUsd: number;
  requests: number;
  activeTimeMs: number;
  tokenIntensity: 0 | 1 | 2 | 3 | 4;
  costIntensity: 0 | 1 | 2 | 3 | 4;
}

export interface ActivityEngagementSummary {
  activeDays: number;
  windowDays: number;
  currentStreak: number;
  longestStreak: number;
  peakDayTokens: number;
  peakDayCostUsd: number;
  peakDayDate: string | null;
  activeTimeMs: number;
  favoriteModelId: string | null;
  favoriteModelName: string | null;
  unpricedTokens: number;
}

export interface DailyLedgerRow {
  date: string;
  topModelId: string | null;
  topModelName: string | null;
  topModelProvider: ModelProvider | null;
  topSource: ConcreteTelemetrySourceId;
  tokens: number;
  costUsd: number;
  requests: number;
  cacheHitRatePct: number;
  deltaPct: number | null;
  bySourceUsd: Record<ConcreteTelemetrySourceId, number>;
  bySourceTokens: Record<ConcreteTelemetrySourceId, number>;
}

export interface OhlcCandle {
  bucketLabel: string;
  startDate: string;
  endDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  total: number;
  up: boolean;
}

export interface AuthMethodBreakdownRow {
  authMethod: DirectAuthMethod;
  label: string;
  users: number;
  requests: number;
  totalTokens: number;
  totalUsd: number;
  sharePct: number;
}

export interface TestTelemetrySourceInput {
  source: ConcreteTelemetrySourceId;
  tableFqn?: string | null;
}

export interface TestTelemetrySourceResponse {
  ok: boolean;
  source: ConcreteTelemetrySourceId;
  status: 'live' | 'not_configured' | 'degraded';
  billingModel: 'vertex_payg';
  target: string | null;
  rowCountSampled?: number;
  message: string;
}

export interface TestWebhookInput {
  channel: 'slack' | 'teams';
  webhookUrl?: string | null;
}

export interface TestWebhookResponse {
  ok: boolean;
  channel: 'slack' | 'teams';
  statusCode?: number;
  message: string;
}

export type EmailTransport = 'smtp' | 'webhook' | 'none';

export interface TestEmailResponse {
  ok: boolean;
  transport: EmailTransport;
  recipients: string[];
  message: string;
}

export interface RoiSummary {
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
  totalOptimizationSavingsUsd: number;
  effectiveDiscountPct: number;
  seatBenchmarkUsdPerUser: number;
  equivalentSeatCostUsd: number | null;
  paygVsSeatsSavingsUsd: number | null;
  paygVsSeatsSavingsPct: number | null;
  idleProvisionedUsersCount: number;
  idleSeatWasteAvoidedUsd: number | null;
  periodProrationFactor: number;
}

export interface ScopeBreadcrumbItem {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
}

export interface TokenUsageAnalyticsResponse {
  generatedAt: string;
  timezone?: string;
  source: 'bigquery' | 'sql';
  billingModel?: 'vertex_payg';
  activeSource?: TelemetrySourceId;
  sourceHealth?: TelemetrySourceHealth[];
  customVsLitellmDriftPct?: number | null;
  range: UsageTimeRange;
  month?: string | null;
  sinceIso: string;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    costCenter: string | null;
    effectiveLimitUsd: number | null;
    monthlyUncapped?: boolean;
    utilizationPct: number | null;
    tpmLimit: number | null;
    rpmLimit: number | null;
    maxParallelRequests: number | null;
    clamped?: boolean;
    breadcrumbs?: ScopeBreadcrumbItem[];
  };
  filters: {
    provider: string;
    modelId: string | null;
    clientSurface: string | null;
    telemetrySource?: TelemetrySourceId;
  };
  summary: TokenCostBreakdown & {
    requestCount: number;
    allowCount: number;
    downgradedCount: number;
    blockedCount: number;
    maskedCount?: number;
    activeUsersCount: number;
    avgCostPerRequestUsd: number;
    avgTokensPerRequest: number;
    avgCostPerActiveUserUsd: number;
    frontierSharePct: number;
  };
  roi?: RoiSummary;
  adoption?: {
    provisionedUsersCount: number;
    activeUsersCount: number;
    activeUsers7dCount?: number;
    activeUsers28dCount?: number;
    adoptionRatePct: number;
    medianSpendPerActiveUserUsd: number;
    avgSpendPerActiveUserUsd: number;
    funnel: AdoptionFunnelStage[];
    spendDistribution: SpendDistributionBucket[];
  };
  guardrails?: {
    blockedCount: number;
    maskedCount?: number;
    downgradedCount: number;
    /** People past the first alert threshold of their own daily or monthly cap (same value as `nearCapPeopleCount`). */
    nearCapCount: number;
    nearCapPeopleCount?: number;
    /** Teams in the selected scope past the first alert threshold of the team cap. */
    nearCapTeamsCount?: number;
    pendingTopupsCount: number;
  };
  previousPeriod?: {
    spendUsd: number;
    requestCount: number;
    cacheSavingsUsd: number;
    activeUsers: number;
    dailySeries: PreviousPeriodDailyPoint[];
  };
  pendingTopups?: TopUpRequest[];
  recentAlerts?: BudgetAlertEvent[];
  reconciliation?: {
    status: ReconciliationStatus;
    driftPct: number;
    driftPctSigned: number | null;
    error: string | null;
    rows: BillingReconciliationRow[];
  };
  archivedTeamsSpendUsd?: number;
  forecast: SpendForecast;
  dailySeries: DailyUsagePoint[];
  byModel: ModelUsageRow[];
  childScopeType: ScopeType | 'surface';
  byChildScope: ScopeUsageRow[];
  childPagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  previousDailySeries?: PreviousPeriodDailyPoint[];
  hourlySeries?: HourlyDemandPoint[];
  bySurface: SurfaceUsageRow[];
  litellmNative: LiteLlmNativeSyncSummary;
  velocity?: TokenVelocitySummary;
  activityHeatmap?: ActivityHeatmapDay[];
  engagement?: ActivityEngagementSummary;
  dailyLedger?: DailyLedgerRow[];
  authMethodBreakdown?: AuthMethodBreakdownRow[];
  /** True when one or more aggregated usage/cost rows relied on fallback pricing rates. */
  hasFallbackPricing?: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
}

// ---------------------------------------------------------------------------
// (j) FinOps for AI Coding Tools: Efficiency, What-If, Chargeback & FOCUS 1.2
// ---------------------------------------------------------------------------

export type EffortTier = 'low' | 'medium' | 'high' | 'xhigh' | 'default';

export interface EffortTierRow {
  tier: EffortTier;
  label: string;
  requestCount: number;
  totalTokens: number;
  thinkingTokens: number;
  totalUsd: number;
  sharePct: number;
}

export interface ModelEfficiencyRow {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  requestCount: number;
  requestSharePct: number;
  totalUsd: number;
  spendSharePct: number;
  /** Spend share divided by request share (>2.0 highlights expensive frontier over-provisioning). */
  spendToVolumeRatio: number;
  totalTokens: number;
  effectiveUsdPer1mTokens: number;
  cacheHitRatePct: number;
  missedCacheSavingsUsd: number;
  thinkingTokens: number;
  thinkingCostUsd: number;
  thinkingCostSharePct: number;
  thinkingToOutputRatio: number;
  avgInputTokens: number;
  longContextRequests: number;
  longContextCostUsd: number;
}

export interface UnitEconomicsDailyPoint {
  date: string;
  usdPer1mTokens: number;
  cacheHitRatePct: number;
  thinkingCostSharePct: number;
  usdPerActiveDev: number;
  usdPerRequest: number;
  activeUsers: number;
  totalUsd: number;
  totalTokens: number;
  requests: number;
}

export interface ParetoCurvePoint {
  userPct: number;
  spendPct: number;
}

export interface SpendConcentrationSummary {
  activeUsersCount: number;
  top10PctUserCount: number;
  top10PctSpendShare: number;
  top20PctUserCount: number;
  top20PctSpendShare: number;
  giniCoefficient: number;
  medianUserSpendUsd: number;
  p90UserSpendUsd: number;
  outlierThresholdUsd: number;
  outlierUsersCount: number;
  paretoCurve: ParetoCurvePoint[];
}

export type RunawayTriggerReason =
  | 'hourly_spend'
  | 'hourly_requests'
  | 'context_bloat'
  | 'retry_storm';

export interface RunawayBurstEvent {
  userId: string;
  userEmail: string;
  displayName: string;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  hourIso: string;
  requestCount: number;
  spendUsd: number;
  avgInputTokens: number;
  errorCount: number;
  topModel: string;
  triggerReasons: RunawayTriggerReason[];
  sampleTraceId: string | null;
}

export interface SpendDriverItem {
  id: string;
  label: string;
  subtitle: string | null;
  currentUsd: number;
  previousUsd: number;
  deltaUsd: number;
  deltaPct: number | null;
}

export interface SpendVarianceAttribution {
  currentPeriodUsd: number;
  previousPeriodUsd: number;
  totalDeltaUsd: number;
  totalDeltaPct: number | null;
  topScopeDrivers: SpendDriverItem[];
  topModelDrivers: SpendDriverItem[];
  topOutlierUsers: Array<{
    userId: string;
    displayName: string;
    email: string;
    teamName: string;
    spendUsd: number;
    multipleOfMedian: number;
    topModel: string | null;
  }>;
}

export type FinOpsRecommendationCategory =
  | 'model_routing'
  | 'prompt_cache'
  | 'thinking_tax'
  | 'long_context'
  | 'budget_rightsize'
  | 'chronic_topups'
  | 'idle_keys';

export type FinOpsActionTarget =
  | 'policy_drawer'
  | 'active_keys'
  | 'audit_logs'
  | 'simulator'
  | 'topups';

export interface FinOpsRecommendation {
  id: string;
  category: FinOpsRecommendationCategory;
  severity: 'high' | 'medium' | 'info';
  title: string;
  detail: string;
  estimatedMonthlySavingsUsd: number | null;
  /** Short assumption summary backing the recommendation estimate (e.g. `'40% of frontier'`). */
  assumptionLabel?: string;
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  actionLabel: string;
  actionTarget: FinOpsActionTarget;
}

export interface WhatIfModelBaseline {
  modelId: string;
  displayName: string;
  tier: ModelTier;
  requestCount: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  totalUsd: number;
  inputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  outputUsdPer1m: number;
  thinkingOutputUsdPer1m: number;
}

export interface WhatIfBaseline {
  periodDays: number;
  monthlyMultiplier: number;
  currentMonthlyRunRateUsd: number;
  currentCacheHitRatePct: number;
  currentThinkingCostUsd: number;
  currentFrontierUsd: number;
  activeUsersCount: number;
  /** Monthly-projected spend per active user (sorted descending) for cap-sensitivity modeling. */
  activeUserMonthlySpendsUsd: number[];
  models: WhatIfModelBaseline[];
  targetEconomyModels: Array<{
    modelId: string;
    displayName: string;
    inputUsdPer1m: number;
    cachedInputUsdPer1m: number;
    outputUsdPer1m: number;
    thinkingOutputUsdPer1m: number;
  }>;
}

export interface WhatIfScenarioInput {
  /** Percentage (0–80) of frontier & pro model traffic shifted to targetEconomyModelId. */
  frontierShiftPct: number;
  targetEconomyModelId: string;
  /** Target prompt cache hit rate (0–90). Savings apply only if above baseline. */
  targetCacheHitPct: number;
  /** Percentage (0–60) reduction in reasoning/thinking token volume via medium effort discipline. */
  thinkingReductionPct: number;
  /** Simulated monthly per-user USD cap (null disables cap simulation). */
  simulatedUserMonthlyCapUsd: number | null;
  /** Auto-downgrade threshold % for cap-impact count (default 90). */
  downgradePct?: number;
}

export interface WhatIfScenarioResult {
  baselineMonthlyUsd: number;
  simulatedMonthlyUsd: number;
  monthlySavingsUsd: number;
  annualizedSavingsUsd: number;
  savingsPct: number;
  savingsByLever: {
    modelRoutingUsd: number;
    promptCacheUsd: number;
    thinkingDisciplineUsd: number;
    userCapUsd: number;
  };
  capImpact: {
    activeUsersCount: number;
    usersHittingDowngradeCount: number;
    usersHittingHardStopCount: number;
    impactedUserPct: number;
  };
}

export interface FinOpsEfficiencyResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    clamped?: boolean;
  };
  thresholds: {
    cacheTargetPct: number;
    runawayHourlyUsdThreshold: number;
    runawayHourlyReqThreshold: number;
  };
  kpis: {
    blendedUsdPer1mTokens: number;
    previousBlendedUsdPer1mTokens: number | null;
    thinkingTaxUsd: number;
    thinkingCostSharePct: number;
    thinkingToOutputRatio: number;
    cacheHitRatePct: number;
    missedCacheOpportunityUsd: number;
    longContextCliffRequests: number;
    longContextCliffUsd: number;
    contextBloat100kRequests: number;
    frictionEventsCount: number;
    frictionBreakdown: {
      modelArmor400: number;
      policy403: number;
      budget429: number;
      disconnect499: number;
      upstream5xx: number;
    };
  };
  modelEfficiency: ModelEfficiencyRow[];
  effortBreakdown: EffortTierRow[];
  unitEconomicsDaily: UnitEconomicsDailyPoint[];
  concentration: SpendConcentrationSummary;
  runawayBursts: RunawayBurstEvent[];
  varianceAttribution: SpendVarianceAttribution;
  recommendations: FinOpsRecommendation[];
  whatIfBaseline: WhatIfBaseline;
  /** True when one or more events or model pricing lookups fell back to estimated default rates. */
  hasFallbackPricing?: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
}

export type AllocationHealth = 'under_utilized' | 'balanced' | 'constrained';

export interface CostCenterBvaRow {
  costCenter: string;
  buIds: string[];
  buNames: string[];
  provisionedUsers: number;
  activeUsers: number;
  allocatedBudgetUsd: number;
  topUpsGrantedUsd: number;
  effectiveBudgetUsd: number;
  actualSpendUsd: number;
  varianceUsd: number;
  variancePct: number | null;
  utilizationPct: number | null;
  allocationHealth: AllocationHealth;
  paygVsSeatsSavingsUsd: number | null;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
}

export type Focus12PricingCategory = 'Standard' | 'Committed' | 'Negotiated';

export interface Focus12Record {
  BillingPeriodStart: string;
  BillingPeriodEnd: string;
  ChargePeriodStart: string;
  ChargePeriodEnd: string;
  ChargeCategory: 'Usage';
  ChargeFrequency: 'Usage-Based';
  BillingAccountId: string;
  BillingAccountName: string;
  SubAccountId: string;
  SubAccountName: string;
  ProviderName: string;
  PublisherName: string;
  ServiceCategory: 'AI and Machine Learning';
  ServiceName: 'Vertex AI / Antigravity PAYG';
  SkuId: string;
  SkuPriceId: string;
  PricingCategory: Focus12PricingCategory;
  PricingUnit: '1M Tokens';
  PricingQuantity: number;
  ListUnitPrice: number;
  ListCost: number;
  ContractedCost?: number;
  EffectiveCost: number;
  BilledCost: number;
  BillingCurrency: 'USD';
  Tags: string;
}

export interface ChargebackReportResponse {
  generatedAt: string;
  timezone: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  range: UsageTimeRange;
  month: string | null;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
  };
  summary: {
    totalAllocatedBudgetUsd: number;
    totalTopUpsGrantedUsd: number;
    totalEffectiveBudgetUsd: number;
    totalActualSpendUsd: number;
    netVarianceUsd: number;
    strandedBudgetUsd: number;
    underUtilizedCount: number;
    constrainedCount: number;
    unallocatedDirectVertexUsd: number;
    totalFocusRows: number;
    /** True when one or more chargeback rows relied on fallback pricing rates. */
    hasFallbackPricing?: boolean;
  };
  costCenterRows: CostCenterBvaRow[];
  focusPreview: Focus12Record[];
  /** True when one or more chargeback rows relied on fallback pricing rates. */
  hasFallbackPricing?: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  /** Exchange rate locked when this billing period was closed, if closed. */
  lockedExchangeRate?: number | null;
  /** Display currency locked when this billing period was closed, if closed. */
  lockedDisplayCurrency?: DisplayCurrency | null;
  /** True when rows and totals were served from a stored closed-period snapshot. */
  snapshotUsed?: boolean;
}

export interface FinOpsDigestPayload {
  generatedAt: string;
  periodLabel: string;
  scopeName: string;
  mtdSpendUsd: number;
  effectiveBudgetUsd: number | null;
  utilizationPct: number | null;
  projectedEomUsd: number;
  projectedEomPct: number | null;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
  paygVsSeatsSavingsUsd: number | null;
  activeUsersCount: number;
  provisionedUsersCount: number;
  pendingTopupsCount: number;
  anomalyDetected: boolean;
  anomalyRatio: number;
  runawayBurstsCount: number;
  topMovers: Array<{ label: string; spendUsd: number; deltaUsd: number }>;
  topRecommendation: {
    title: string;
    estimatedMonthlySavingsUsd: number | null;
  } | null;
  slackConfigured: boolean;
  teamsConfigured: boolean;
}

export interface SendDigestResponse {
  ok: boolean;
  sentAt: string;
  deliveries: Array<{
    channel: 'slack' | 'teams';
    ok: boolean;
    statusCode?: number;
    message: string;
  }>;
  digest: FinOpsDigestPayload;
}

export interface DeveloperCoachingTip {
  id: string;
  severity: 'info' | 'warning';
  title: string;
  detail: string;
}

export interface DeveloperCoachingSummary {
  projectedEomUsd: number;
  projectedCrossingDate: string | null;
  projectedCrossingKind: 'downgrade' | 'hard_stop' | null;
  personalCacheHitRatePct: number;
  teamAvgCacheHitPct: number | null;
  thinkingCostSharePct: number;
  longContextRequests: number;
  dailyBurn14d: Array<{ date: string; spendUsd: number; requests: number }>;
  topModels: Array<{
    modelId: string;
    displayName: string;
    provider: ModelProvider;
    spendUsd: number;
    spendSharePct: number;
    requestSharePct: number;
    requests: number;
  }>;
  topTools?: Array<{
    toolName: string;
    category: ToolCategory;
    mcpServer: string | null;
    invocations: number;
    errorRatePct: number;
    avgDurationMs: number | null;
  }>;
  tips: DeveloperCoachingTip[];
}

// ---------------------------------------------------------------------------
// (k) Dual-Layer Antigravity Tool & Agentic Usage Telemetry (Plane A Metadata)
// ---------------------------------------------------------------------------

export type ToolCategory =
  | 'filesystem'
  | 'terminal'
  | 'code_search'
  | 'web_browser'
  | 'mcp'
  | 'subagent'
  | 'planning'
  | 'hook'
  | 'command'
  | 'other';

export type ToolTelemetrySource = 'gateway_wire' | 'client_otlp';
export type ToolEventKind = 'tool_execution' | 'agent_turn' | 'hook_execution' | 'command_usage';
export type ToolExecutionStatus = 'DONE' | 'ERROR' | 'CANCELED' | 'DENIED' | 'PROPOSED';

/** Plane A metadata-only tool or agentic execution event (zero prompts, args, paths, or stdout). */
export interface ToolUsageEvent {
  eventId: string;
  eventTs: string;
  telemetrySource: ToolTelemetrySource;
  eventKind: ToolEventKind;
  requestId: string | null;
  traceId: string | null;
  conversationId: string | null;
  trajectoryId: string | null;
  executionId: string | null;
  toolCallId: string | null;
  orgId: string;
  buId: string;
  teamId: string;
  userId: string;
  userEmail: string;
  userName?: string | null;
  clientSurface: string;
  clientVersion: string | null;
  authMethod: string | null;
  servedModel: string | null;
  toolName: string;
  toolCategory: ToolCategory;
  mcpServer: string | null;
  stepType: string | null;
  status: ToolExecutionStatus;
  errorCode: string | null;
  durationMs: number | null;
  argBytes: number | null;
  resultBytes: number | null;
  resultEstTokens: number | null;
  declaredToolCount: number | null;
  toolSchemaEstTokens: number | null;
  attributedUsd: number | null;
  generatorInvocations: number | null;
  programmingLanguage: string | null;
  terminationReason: string | null;
  repoSlug?: string | null;
  projectTag?: string | null;
  workflowType?: string | null;
}

export interface ToolLeaderboardRow {
  toolName: string;
  category: ToolCategory;
  mcpServer: string | null;
  invocations: number;
  sharePct: number;
  successCount: number;
  errorCount: number;
  deniedCount: number;
  canceledCount: number;
  successRatePct: number;
  errorRatePct: number;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  avgResultEstTokens: number;
  attributedUsd: number;
  uniqueUsers: number;
  primarySource: ToolTelemetrySource;
}

export interface McpServerUsageRow {
  mcpServer: string;
  toolCount: number;
  topTools: string[];
  invocations: number;
  shareOfMcpPct: number;
  errorRatePct: number;
  p95DurationMs: number | null;
  attributedUsd: number;
  resultEstTokens: number;
  uniqueUsers: number;
}

export interface ToolCategoryMixRow {
  category: ToolCategory;
  label: string;
  invocations: number;
  sharePct: number;
  errorCount: number;
  errorRatePct: number;
  attributedUsd: number;
}

export interface ToolDailyPoint {
  date: string;
  totalInvocations: number;
  errorCount: number;
  errorRatePct: number;
  filesystem: number;
  terminal: number;
  codeSearch: number;
  mcp: number;
  webBrowser: number;
  subagent: number;
  planning: number;
  other: number;
}

export interface HookOutcomeRow {
  hookName: string;
  invocations: number;
  allowedCount: number;
  deniedCount: number;
  errorCount: number;
  avgDurationMs: number | null;
}

export interface ClientFleetRow {
  clientSurface: string;
  clientVersion: string;
  events: number;
  uniqueUsers: number;
  otlpEnabled: boolean;
}

export interface ToolScopeBreakdownRow {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  subtitle?: string | null;
  invocations: number;
  mcpInvocations: number;
  errorCount: number;
  errorRatePct: number;
  attributedUsd: number;
  resultEstTokens: number;
  topTool: string | null;
  uniqueUsers: number;
}

export interface ToolUsageAnalyticsResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
  };
  coverage: {
    gatewayWireActive: boolean;
    gatewayWireEvents: number;
    clientOtlpActive: boolean;
    clientOtlpEvents: number;
    clientOtlpUsers: number;
    deduplicatedCount: number;
    otlpEndpointUrl: string;
  };
  summary: {
    totalInvocations: number;
    previousPeriodInvocations: number;
    invocationsDeltaPct: number | null;
    builtinInvocations: number;
    mcpInvocations: number;
    mcpSharePct: number;
    successRatePct: number;
    errorCount: number;
    deniedCount: number;
    canceledCount: number;
    activeMcpServers: number;
    distinctToolsUsed: number;
    toolSchemaEstTokens: number;
    toolResultEstTokens: number;
    toolTokenTaxSharePct: number | null;
    estimatedToolTokenTaxUsd: number;
    avgToolsPerInferenceTurn: number;
    p50DurationMs: number | null;
    p95DurationMs: number | null;
    avgLlmCallsPerAgentTurn: number | null;
    totalAgentTurns: number;
    totalHookEvaluations: number;
    hookDeniedCount: number;
    /** True when tool cost attribution fell back to estimated default pricing rates. */
    hasFallbackPricing?: boolean;
  };
  dailyTrend: ToolDailyPoint[];
  categoryMix: ToolCategoryMixRow[];
  topTools: ToolLeaderboardRow[];
  mcpServers: McpServerUsageRow[];
  hookOutcomes: HookOutcomeRow[];
  clientFleet: ClientFleetRow[];
  byScope: ToolScopeBreakdownRow[];
  tablePagination: {
    page: number;
    pageSize: number;
    totalTools: number;
    totalPages: number;
  };
  /** True when tool cost attribution fell back to estimated default pricing rates. */
  hasFallbackPricing?: boolean;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
}

export interface PaginatedToolLogsResponse {
  generatedAt: string;
  source: 'bigquery' | 'sql';
  items: ToolUsageEvent[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ---------------------------------------------------------------------------
// (l) Zero-Key-Exposure Broker, Enrolled Devices, Partner Federation & MDM
// ---------------------------------------------------------------------------

export interface EcP256PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export type EnrolledDeviceStatus = 'active' | 'revoked';

export interface EnrolledDevice {
  deviceId: string;
  userId: string;
  userEmail: string;
  userDisplayName?: string;
  buId?: string;
  teamId?: string;
  deviceName: string;
  os: string;
  arch: string;
  clientVersion: string;
  jwkThumbprint: string;
  status: EnrolledDeviceStatus;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
}

export interface PaginatedDevicesResponse {
  generatedAt: string;
  items: EnrolledDevice[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface PendingDeviceEvictionPreview {
  deviceId: string;
  deviceName: string;
  os: string;
  arch: string;
  lastSeenAt: string | null;
}

export interface PendingDeviceEnrollmentInfo {
  enrollmentId: string;
  deviceName: string;
  os: string;
  arch: string;
  clientVersion: string;
  requestIpPrefix: string | null;
  /** Network prefix observed for the approving browser session (anti-phishing comparison). */
  approverIpPrefix?: string | null;
  /** True when the requesting workstation and approving browser come from different IP prefixes. */
  ipPrefixMismatch?: boolean;
  /** Maximum active enrolled devices allowed per user under current settings. */
  maxDevicesPerUser?: number;
  /** Count of the approving user's currently active enrolled devices. */
  activeDeviceCount?: number;
  /** Least-recently-used active devices that will be signed out if this enrollment is approved. */
  willSignOutDevices?: PendingDeviceEvictionPreview[];
  createdAt: string;
  expiresAt: string;
}

export type PendingDeviceEnrollmentResponse = PendingDeviceEnrollmentInfo;

export type PartnerVerificationMethod = 'jwks_url' | 'public_key_pem' | 'hmac_secret';

export interface PartnerFederationConfig {
  partnerId: string;
  name: string;
  enabled: boolean;
  issuer: string;
  audience: string;
  verificationMethod: PartnerVerificationMethod;
  jwksUrl: string | null;
  publicKeyPem: string | null;
  secretEnvVar: string | null;
  citizenIdClaim: string;
  emailDomainFallback: string;
  defaultTeamId: string | null;
  allowedTeamIds?: string[];
  allowAutoProvision: boolean;
  defaultMonthlyUsdLimit: number;
  defaultDailyUsdLimit: number;
  maxParallelRequests: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePartnerFederationInput {
  partnerId?: string;
  name: string;
  enabled?: boolean;
  issuer: string;
  audience: string;
  verificationMethod: PartnerVerificationMethod;
  jwksUrl?: string | null;
  publicKeyPem?: string | null;
  secretEnvVar?: string | null;
  citizenIdClaim?: string;
  emailDomainFallback?: string;
  defaultTeamId?: string | null;
  allowedTeamIds?: string[];
  allowAutoProvision?: boolean;
  defaultMonthlyUsdLimit?: number;
  defaultDailyUsdLimit?: number;
  maxParallelRequests?: number;
}

export interface UpdatePartnerFederationInput {
  name?: string;
  enabled?: boolean;
  issuer?: string;
  audience?: string;
  verificationMethod?: PartnerVerificationMethod;
  jwksUrl?: string | null;
  publicKeyPem?: string | null;
  secretEnvVar?: string | null;
  citizenIdClaim?: string;
  emailDomainFallback?: string;
  defaultTeamId?: string | null;
  allowedTeamIds?: string[];
  allowAutoProvision?: boolean;
  defaultMonthlyUsdLimit?: number;
  defaultDailyUsdLimit?: number;
  maxParallelRequests?: number;
}

export interface PartnerTestConnectionInput {
  partnerId?: string;
  issuer: string;
  audience: string;
  verificationMethod: PartnerVerificationMethod;
  jwksUrl?: string | null;
  publicKeyPem?: string | null;
  secretEnvVar?: string | null;
}

export interface PartnerLiveTestResponse {
  ok: boolean;
  verificationMethod: PartnerVerificationMethod;
  latencyMs: number;
  message: string;
  keyCount?: number;
  keyIds?: string[];
  algorithmHint?: string;
  remediation?: string | null;
}

export interface EnrollmentDeepLinks {
  antigravityIde: string;
  desktopApp: string;
  vscode?: string;
  vscodeInsiders?: string;
}

export interface PartnerHandoffDownloads {
  vsixUrl: string;
  macosPkgUrl: string;
  windowsMsiUrl: string;
  linuxDebUrl: string;
  linuxRpmUrl: string;
  checksumsUrl: string;
  manifestUrl: string;
}

export interface PartnerHandoffInstallCommands {
  unix: string;
  windows: string;
  revertUnix: string;
  revertWindows: string;
}

export interface PartnerHandoffResponse {
  bootstrapCode: string;
  expiresAt: string;
  userId: string;
  userEmail: string;
  teamId: string;
  teamName: string;
  isNewCitizen: boolean;
  ssoLaunchUrl: string;
  ssoCode?: string;
  primaryDistributionChannel: PrimaryDistributionChannel;
  pipeToShellAllowed: boolean;
  deepLinks: EnrollmentDeepLinks;
  downloads: PartnerHandoffDownloads;
  installCommands: PartnerHandoffInstallCommands | null;
}

export interface SelfBootstrapResponse {
  bootstrapCode: string;
  expiresAt: string;
  brokerUrl: string;
  gatewayUrl: string;
  controlPlaneUrl: string;
  deepLinks: EnrollmentDeepLinks;
}

export interface BrokerAllowedModelEntry {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  supportsThinking: boolean;
  supportsThoughtCirculation?: boolean;
  /** Resolved or overridden reasoning effort levels (`[]` = disabled / single flat row). */
  effortLevels?: EffortLevel[] | null;
}

export type BrokerBudgetAction = 'allowed' | 'downgraded' | 'blocked';

export interface SharedPoolNotice {
  scope: 'team' | 'bu' | 'org';
  scopeName?: string;
  teamId?: string | null;
  teamName?: string | null;
  state: 'downgraded' | 'blocked';
  downgradeModelName?: string | null;
}

export interface PersonalAllowanceMeta {
  source: EffectiveAllowanceSource;
  sourceScopeName: string;
  safeDailyPaceUsd: number | null;
  daysRemainingInPeriod: number;
}

export interface BrokerUsageLimitScope {
  scope: 'user_daily' | 'user_monthly' | 'team_monthly' | 'bu_monthly';
  label: string;
  spendUsd: number;
  limitUsd: number | null;
  uncapped: boolean;
  utilizationPct: number;
  remainingPct: number;
  status: BudgetStatus;
  resetAtIso: string;
  downgradePct: number;
  hardStopPct: number;
  activeTopupUsd: number;
  /** True when team/BU dollar totals have been redacted for a non-admin caller. */
  redacted?: boolean;
}

export interface BrokerUsageWindowSummary {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  spendUsd: number;
  cacheSavedUsd: number;
  cacheHitRatePct: number;
  requestCount: number;
  avgTokensPerSec: number;
  blockedCount?: number;
  maskedCount?: number;
}

export interface BrokerDailyBurnPoint {
  date: string;
  spendUsd: number;
  totalTokens: number;
  requests: number;
}

export interface BrokerTopModelItem {
  modelId: string;
  displayName: string;
  provider: ModelProvider;
  spendUsd: number;
  totalTokens: number;
  requests: number;
  spendSharePct: number;
}

export interface BrokerTopToolItem {
  toolName: string;
  category: ToolCategory;
  invocations: number;
  errorCount: number;
}

export interface BrokerRecentRequestItem {
  requestId: string;
  timestamp: string;
  requestedModel: string;
  servedModel: string;
  servedDisplayName?: string;
  requestedDisplayName?: string;
  provider?: ModelProvider;
  budgetAction: BrokerBudgetAction;
  errorCode?: string | null;
  triggeredScope?: string | null;
  httpStatus?: number | null;
  blockCategory?: BlockCategory | null;
  blockReasonLabel?: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  costUsd: number;
  latencyMs: number;
  tokensPerSec: number;
  clientSurface: string;
  traceId: string;
}

export type PersonalRecentRequestItem = BrokerRecentRequestItem;

export interface BrokerTopUpRequestInput {
  scopeType?: TopUpScopeType;
  scopeId?: string;
  teamId?: string;
  requestedUsd: number;
  durationDays?: number;
  targetPeriod?: TopUpTargetPeriod;
  justification: string;
}

export interface BrokerLatestTopUpRequest {
  requestId: string;
  scopeType: TopUpScopeType;
  scopeId: string;
  scopeName: string | null;
  status: TopUpStatus;
  requestedUsd: number;
  approvedUsd: number | null;
  durationDays: number;
  targetPeriod: TopUpTargetPeriod;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
  approverName: string | null;
  approverEmail: string | null;
  decisionNote: string | null;
  requesterCount: number;
}

export interface BrokerUsageDeviceItem {
  deviceId: string;
  deviceName: string;
  os: string;
  arch: string;
  lastSeenAt: string;
  isCurrentDevice: boolean;
}

/** Active primary or secondary team membership available for project-budget attribution via `X-AGY-Team-Id`. */
export interface PersonalUsageTeamOption {
  teamId: string;
  teamName: string;
  buId?: string;
  buName?: string;
  isPrimary: boolean;
  monthlyLimitUsd?: number | null;
  monthlySpentUsd?: number | null;
  monthlyUncapped?: boolean;
  utilizationPct?: number | null;
  expiresAt?: string | null;
  /** True when team dollar totals have been redacted for a non-admin caller. */
  redacted?: boolean;
}

export interface BrokerCopilotSettings {
  enabled: boolean;
  defaultModelId: string | null;
  smallTaskModelId: string | null;
}

export interface BrokerClaudeCodeSettings {
  enabled: boolean;
  defaultModelId: string | null;
  smallTaskModelId: string | null;
  opusModelId: string | null;
  sonnetModelId: string | null;
  disableNonessentialTraffic: boolean;
}

export type CodexReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface BrokerCodexSettings {
  enabled: boolean;
  defaultModelId: string | null;
  reasoningEffort: CodexReasoningEffort | null;
}

export interface BrokerModelPricingEntry {
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  thinkingOutputUsdPer1m: number;
  cacheWriteUsdPer1m: number | null;
  cacheWriteEffectiveAt: string | null;
  longContextThreshold: number;
  longContextMultiplier: number;
}

export interface BrokerPersonalUsageResponse {
  user: {
    userId: string;
    email: string;
    displayName: string;
    teamName: string;
    buName: string;
    orgName: string;
    role: UserRole;
    cohortExpiresAt: string | null;
  };
  currency: {
    code: DisplayCurrency;
    exchangeRateToUsd: number;
  };
  limits: {
    daily: BrokerUsageLimitScope;
    monthly: BrokerUsageLimitScope;
    teamMonthly: BrokerUsageLimitScope;
    buMonthly: BrokerUsageLimitScope;
  };
  windows: {
    today: BrokerUsageWindowSummary;
    month: BrokerUsageWindowSummary;
    rolling14d: BrokerUsageWindowSummary;
  };
  dailyBurn14d: BrokerDailyBurnPoint[];
  topModels: BrokerTopModelItem[];
  topTools: BrokerTopToolItem[];
  recentRequests: BrokerRecentRequestItem[];
  devices: BrokerUsageDeviceItem[];
  telemetryHealth?: PortalTelemetryHealth;
  sharedPoolNotice?: SharedPoolNotice | null;
  allowanceMeta?: PersonalAllowanceMeta;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  personalReqsMtd?: number;
  blockedCount?: number;
  maskedCount?: number;
  /** Active team ID selected via `X-AGY-Team-Id` (or query param), or the user's primary team when unset. */
  selectedTeamId?: string | null;
  /** Display name of `selectedTeamId`. */
  selectedTeamName?: string | null;
  /** Active primary and secondary team memberships available to charge work to. */
  availableTeams?: PersonalUsageTeamOption[];
  /** Most recent top-up request the user opened or joined (still pending or active in the last 24h). */
  latestTopUpRequest?: BrokerLatestTopUpRequest | null;
  /** Most restrictive budget scope currently blocking or downgrading the user, if any. */
  limitingScope?: EnforcementScope | null;
  /** Team ID when `limitingScope` is `team_monthly`. */
  limitingTeamId?: string | null;
  /** Team display name when `limitingScope` is `team_monthly`. */
  limitingTeamName?: string | null;
  /** Organization-level GitHub Copilot settings for client configuration. */
  copilotSettings?: BrokerCopilotSettings;
  /** Organization-level Claude Code settings for client configuration. */
  claudeCodeSettings?: BrokerClaudeCodeSettings;
  /** Organization-level OpenAI Codex settings for client configuration. */
  codexSettings?: BrokerCodexSettings;
  /** Per-model catalog pricing (enabled models) for client-side call cost calculation. */
  modelPricing?: Record<string, BrokerModelPricingEntry>;
  links: {
    portalUrl: string;
    topUpUrl: string;
  };
  syncedAt: string;
}

export type BrokerUsageResponse = BrokerPersonalUsageResponse;

export type SetupManifestArtifactKind = 'vsix' | 'installer' | 'binary';
export type SetupManifestArtifactOs = 'all' | 'macos' | 'windows' | 'linux';
export type SetupManifestArtifactArch = 'universal' | 'amd64' | 'arm64';

export interface SetupManifestArtifact {
  id: string;
  kind: SetupManifestArtifactKind;
  os: SetupManifestArtifactOs;
  arch: SetupManifestArtifactArch;
  filename: string;
  available: boolean;
  sizeBytes: number | null;
  sha256: string | null;
  downloadUrl: string;
}

export interface SetupManifestResponse {
  generatedAt: string;
  deploymentProfile: DeploymentProfile;
  primaryDistributionChannel: PrimaryDistributionChannel;
  channels: {
    ideExtension: boolean;
    desktopInstaller: boolean;
    mdmKits: boolean;
    browserWorkspace: boolean;
    terminalAgent?: boolean;
    pipeToShell: boolean;
  };
  extensionPublisherId: string;
  extensionMarketplaceUrl: string | null;
  officialDownloadDomain: string | null;
  hostedCloudIdeUrl: string | null;
  brokerUrl: string;
  gatewayUrl: string;
  controlPlaneUrl: string;
  checksumsUrl: string;
  /** Semantic version of the hosted Antigravity Connect IDE extension (.vsix). */
  extensionVersion?: string;
  /** Build/stamp hash identifying the hosted extension package for in-IDE auto-update checks. */
  extensionBuildHash?: string | null;
  /** Minimum supported extension/client semantic version enforced by Org Admin policy. */
  minClientVersion?: string | null;
  /** Hex-encoded SHA-256 digest of the stamped .vsix artifact for cryptographic update verification. */
  vsixSha256?: string | null;
  /** True when the hosted .vsix supports cryptographically verified in-IDE auto-updates. */
  autoUpdateSupported?: boolean;
  /** The heading of our models in GitHub Copilot, as it is in the hosted .vsix. */
  copilotModelHeading?: string | null;
  artifacts: SetupManifestArtifact[];
}

export interface PortalScopeSummary {
  name: string;
  monthlySpendUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  utilizationPct: number;
  /** Share of the cap from which cheaper models answer. */
  downgradePct?: number;
  status: UserNode['status'];
  /** True when team/BU/org dollar totals have been redacted for a non-admin developer caller. */
  redacted?: boolean;
}

export interface PortalRunningTotalSeries {
  days: string[];
  cumulativeUsd: number[];
  dailyUsd: number[];
  projectedEomUsd: number;
  monthlyCapUsd: number;
  downgradeUsd: number | null;
}

export interface PortalCacheHitPoint {
  day: string;
  cacheHitPct: number;
  requests: number;
}

export interface PortalRepoSpendRow {
  repoSlug: string;
  costUsd: number;
  requests: number;
}

export interface PortalWorkflowSpendRow {
  workflowType: string;
  costUsd: number;
  requests: number;
}

export interface PortalTelemetryHealth {
  otlpActive: boolean;
  lastOtlpAt: string | null;
  lastClientVersion: string | null;
  lastClientSurface: string | null;
  lastRepoSlug: string | null;
}

export interface PortalMeResponse {
  user: UserNode;
  team: PortalScopeSummary & {
    teamId: string;
    managerEmail: string;
    expiresAt?: string | null;
  };
  bu: PortalScopeSummary & { buId: string };
  org: PortalScopeSummary & { orgId: string };
  periodRange?: string;
  runningTotal?: PortalRunningTotalSeries;
  cacheHitSeries?: PortalCacheHitPoint[];
  byRepo?: PortalRepoSpendRow[];
  byWorkflow?: PortalWorkflowSpendRow[];
  telemetryHealth?: PortalTelemetryHealth;
  sharedPoolNotice?: SharedPoolNotice | null;
  allowanceMeta?: PersonalAllowanceMeta;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  personalReqsMtd?: number;
  blockedCount?: number;
  maskedCount?: number;
  /** Active team ID selected for this usage view, or the user's primary team when unset. */
  selectedTeamId?: string | null;
  /** Display name of `selectedTeamId`. */
  selectedTeamName?: string | null;
  /** Active primary and secondary team memberships available to charge work to. */
  availableTeams?: PersonalUsageTeamOption[];
  /** Compact status list for every active team the user belongs to (no dollar totals). */
  teams?: Array<{
    teamId: string;
    name: string;
    status: UserNode['status'];
    isPrimary: boolean;
  }>;
  gatewayPublicHost?: string;
  controlPlaneHost?: string;
  brokerPublicUrl?: string;
  setupBaseUrl?: string;
  deploymentProfile?: DeploymentProfile;
  zeroExposureBrokerEnabled?: boolean;
  maxDevicesPerUser?: number;
  enrolledDevices?: EnrolledDevice[];
  distIdeExtensionEnabled?: boolean;
  distDesktopInstallerEnabled?: boolean;
  distMdmKitsEnabled?: boolean;
  distBrowserWorkspaceEnabled?: boolean;
  distTerminalAgentEnabled?: boolean;
  allowPipeToShellInstallers?: boolean;
  /** True when an admin turned Claude Code on. */
  claudeCodeEnabled?: boolean;
  /** True when an admin turned OpenAI Codex on. */
  codexEnabled?: boolean;
  primaryDistributionChannel?: PrimaryDistributionChannel;
  extensionPublisherId?: string;
  extensionMarketplaceUrl?: string | null;
  officialDownloadDomain?: string | null;
  hostedCloudIdeUrl?: string | null;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  allowPhase1StaticKeys?: boolean;
  mtlsEnabled?: boolean;
  effectiveAllowedModels?: Array<{
    modelId: string;
    displayName: string;
    provider: ModelCatalogEntry['provider'];
    tier: ModelCatalogEntry['tier'];
  }>;
  coaching?: DeveloperCoachingSummary;
  recentRequests?: PersonalRecentRequestItem[];
  keys: IssuedKey[];
  recentTopups: TopUpRequest[];
  setupSnippets?: {
    mtlsMacosLinux?: string;
    mtlsWindowsPowerShell?: string;
    macosLinux?: string;
    windowsPowerShell?: string;
    userConfigJson?: string;
    phase2Helper?: string;
    curlTest?: string;
  };
}

export type MdmBundleMode =
  | 'extension_only'
  | 'extension_and_agent'
  | 'broker'
  | 'mtls'
  | 'direct_paygo';

export interface MdmManagedToolPolicyFile {
  tool: 'claude-code' | 'codex';
  filename: string;
  targetPath: string;
  content: string;
  format: 'json' | 'toml';
}

export interface MdmBundleResponse {
  os: 'macos' | 'windows' | 'linux';
  mode: MdmBundleMode;
  generatedAt: string;
  adminSettingsJson: string;
  installScriptFilename: string;
  installScriptContent: string;
  detectOrServiceFilename?: string;
  detectOrServiceContent?: string;
  managedToolPolicies?: MdmManagedToolPolicyFile[];
  notes: string[];
}

// ---------------------------------------------------------------------------
// (m) Org-Wide Top Spenders Leaderboard (Workstream 6B) & Tenant Config Export/Import (6C)
// ---------------------------------------------------------------------------

export interface TopSpenderRow {
  rank: number;
  userId: string;
  email: string;
  displayName: string;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  role: UserRole;
  userStatus: UserStatus;
  spendUsd: number;
  mtdSpendUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  utilizationPct: number;
  status: BudgetStatus;
  requestCount: number;
  totalTokens: number;
  cacheHitRatePct: number;
  cacheSavingsUsd: number;
  topModelId: string | null;
  topModelName: string | null;
  avgCostPerRequestUsd: number;
}

export interface TopSpendersResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    clamped?: boolean;
  };
  items: TopSpenderRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: {
    totalSpendUsd: number;
    totalRequests: number;
    totalTokens: number;
    activeUsersCount: number;
    usersWithSpendCount?: number;
    inactiveUsersCount?: number;
  };
}

export interface TenantConfigExport {
  schemaVersion: string;
  exportedAt?: string;
  exportedBy?: string | null;
  organizations: Array<{
    orgId: string;
    name: string;
    costCenter?: string | null;
    active?: boolean;
  }>;
  businessUnits: Array<{
    buId: string;
    orgId: string;
    name: string;
    costCenter?: string | null;
    buAdminEmail?: string | null;
    active?: boolean;
  }>;
  teams: Array<{
    teamId: string;
    buId: string;
    orgId: string;
    name: string;
    managerEmail: string;
    litellmTeamId?: string | null;
    active?: boolean;
    expiresAt?: string | null;
  }>;
  budgetPolicies: Array<{
    scopeType: ScopeType;
    scopeId: string;
    monthlyUsdLimit: number;
    monthlyUncapped?: boolean;
    dailyUsdLimit?: number | null;
    alertPct1?: number;
    alertPct2?: number;
    downgradePct?: number;
    hardStopPct?: number;
    downgradeMap?: Record<string, string>;
    resetTimezone?: string;
    tpmLimit?: number | null;
    rpmLimit?: number | null;
    maxParallelRequests?: number | null;
    allowedModelIds?: string[] | null;
    allowedMcpServers?: string[] | null;
    blockedMcpServers?: string[] | null;
    blockedTools?: string[] | null;
    maxToolSchemaEstTokens?: number | null;
    maxInputTokensPerRequest?: number | null;
    maxCostUsdPerRequest?: number | null;
    enforcementMode?: BudgetEnforcementMode;
  }>;
  models: CreateModelCatalogInput[];
  opsSettings?: UpdateOpsSettingsInput;
  idpConfig?: UpdateIdpConfigInput;
  idpGroupMappings?: CreateIdpGroupMappingInput[];
  partnerConfigs?: CreatePartnerFederationInput[];
}

export interface TenantConfigImportInput {
  dryRun?: boolean;
  replaceIdpGroupMappings?: boolean;
  config: TenantConfigExport;
}

export interface TenantConfigImportResult {
  dryRun: boolean;
  appliedAt: string;
  summary: {
    organizationsUpserted: number;
    businessUnitsUpserted: number;
    teamsUpserted: number;
    policiesUpserted: number;
    modelsUpserted: number;
    opsSettingsUpdated: boolean;
    idpConfigUpdated: boolean;
    idpGroupMappingsUpserted: number;
    partnerConfigsUpserted: number;
  };
  warnings: string[];
}

// ---------------------------------------------------------------------------
// (n) Wave 3: Enterprise Rate Cards, Commitments, Accounting Locks,
//     Programmatic Admin API Tokens & Quarterly Access Certification
// ---------------------------------------------------------------------------

export interface ModelPricingHistoryEntry {
  pricingId: string;
  modelId: string;
  effectiveFrom: string;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m: number;
  thinkingOutputUsdPer1m: number;
  contractedDiscountPct: number;
  pricingCategory: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface CreateModelPricingHistoryInput {
  pricingId?: string;
  modelId: string;
  effectiveFrom?: string;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  cachedInputUsdPer1m?: number;
  thinkingOutputUsdPer1m?: number;
  contractedDiscountPct?: number;
  pricingCategory?: string;
  note?: string | null;
  createdBy?: string | null;
}

export type CommitmentType = 'gcp_cud' | 'provisioned_throughput_gsu' | 'enterprise_commit';

export type CommitmentPoolStatus = 'active' | 'expired';

export interface CommitmentPool {
  commitmentId: string;
  name: string;
  provider: string;
  modelFamily: string | null;
  commitmentType: CommitmentType;
  monthlyCommitmentUsd: number;
  discountPct: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: CommitmentPoolStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCommitmentPoolInput {
  commitmentId?: string;
  name: string;
  provider: string;
  modelFamily?: string | null;
  commitmentType: CommitmentType;
  monthlyCommitmentUsd: number;
  discountPct?: number;
  effectiveFrom: string;
  effectiveTo?: string | null;
  status?: CommitmentPoolStatus;
}

export type BillingPeriodClosureStatus = 'open' | 'locked';

export interface PeriodChargebackCostCenterRow {
  costCenter: string;
  buIds: string[];
  buNames: string[];
  allocatedBudgetUsd: number;
  effectiveBudgetUsd: number;
  actualSpendUsd: number;
  varianceUsd: number;
  utilizationPct: number | null;
  allocationHealth: AllocationHealth;
  topUpsGrantedUsd?: number;
  provisionedUsers?: number;
  activeUsers?: number;
  variancePct?: number | null;
  paygVsSeatsSavingsUsd?: number | null;
  cacheSavingsUsd?: number;
  downgradeSavingsUsd?: number;
}

export interface BillingPeriodClosureSnapshot {
  costCenters: PeriodChargebackCostCenterRow[];
  totalSpendUsd: number;
  totalBudgetUsd: number;
  totalAllocatedBudgetUsd?: number;
  totalTopUpsGrantedUsd?: number;
  unattributedSpendUsd?: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  periodStart?: string;
  periodEnd?: string;
}

export interface BillingPeriodClosure {
  billingMonth: string;
  status: BillingPeriodClosureStatus;
  frozenCurrency: DisplayCurrency;
  frozenFxRate: number;
  totalSpendUsd: number;
  totalBudgetUsd: number;
  disputeNotes: string | null;
  exportSha256: string | null;
  lockedBy: string | null;
  lockedAt: string | null;
  /** Stored chargeback snapshot captured when the period was closed, or null when absent. */
  snapshot?: BillingPeriodClosureSnapshot | null;
  updatedAt: string;
}

export interface UpsertBillingPeriodClosureInput {
  billingMonth: string;
  status: BillingPeriodClosureStatus;
  frozenCurrency?: DisplayCurrency;
  frozenFxRate?: number;
  totalSpendUsd?: number;
  totalBudgetUsd?: number;
  disputeNotes?: string | null;
  exportSha256?: string | null;
  lockedBy?: string | null;
  lockedAt?: string | null;
  snapshot?: BillingPeriodClosureSnapshot | null;
}

export type AdminApiTokenStatus = 'active' | 'revoked';

/** Scoped programmatic admin API token metadata (NEVER exposes `token_hash`). */
export interface AdminApiToken {
  tokenId: string;
  name: string;
  tokenPrefix: string;
  role: UserRole;
  buId: string | null;
  /** Optional explicit team ownership for `team_manager` API tokens. */
  teamId?: string | null;
  scopes: string[];
  ownerUserId: string | null;
  ownerEmail?: string | null;
  ownerDisplayName?: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  status: AdminApiTokenStatus;
  createdAt: string;
}

export interface CreateAdminApiTokenInput {
  name: string;
  role: UserRole;
  buId?: string | null;
  teamId?: string | null;
  scopes?: string[];
  expiresInDays?: number | null;
  expiresAt?: string | null;
}

export type AccessReviewCampaignStatus = 'open' | 'in_progress' | 'completed' | 'canceled';

export type AccessReviewScopeType = 'org' | 'bu' | 'team';

export type AccessReviewItemDecision = 'pending' | 'certify' | 'revoke' | 'downgrade';

export interface AccessReviewCampaign {
  reviewId: string;
  name: string;
  quarterLabel: string;
  scopeType: AccessReviewScopeType;
  scopeId: string;
  status: AccessReviewCampaignStatus;
  dueDate: string | null;
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  updatedAt: string;
  totalItems?: number;
  pendingItems?: number;
  certifiedItems?: number;
  revokedItems?: number;
  downgradedItems?: number;
}

export interface AccessReviewItem {
  itemId: string;
  reviewId: string;
  userId: string;
  userEmail: string;
  displayName: string;
  buId: string;
  teamId: string;
  currentRole: UserRole;
  currentStatus: UserStatus;
  activeKeyCount: number;
  activeDeviceCount: number;
  decision: AccessReviewItemDecision;
  newRole: UserRole | null;
  reviewerEmail: string | null;
  decisionNote: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface AccessReviewWithItems extends AccessReviewCampaign {
  items: AccessReviewItem[];
}

export interface CreateAccessReviewCampaignInput {
  reviewId?: string;
  name: string;
  quarterLabel?: string;
  scopeType?: AccessReviewScopeType;
  scopeId?: string;
  dueDate?: string | null;
  createdBy?: string;
}

export interface DecideAccessReviewItemInput {
  decision: Exclude<AccessReviewItemDecision, 'pending'>;
  newRole?: UserRole | null;
  reviewerEmail?: string;
  decisionNote?: string | null;
}

export interface AccessReviewItemWithCap extends AccessReviewItem {
  monthlyUsdLimit: number | null;
  monthlyUncapped: boolean;
}

export interface PaginatedAccessReviewItemsResponse {
  review: AccessReviewCampaign;
  items: AccessReviewItemWithCap[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts?: Partial<Record<AccessReviewItemDecision, number>>;
}

export interface BulkDecideAccessReviewItemsInput {
  itemIds: string[];
  decision:
    | Exclude<AccessReviewItemDecision, 'pending'>
    | 'certified'
    | 'revoked'
    | 'demoted'
    | 'role_downgraded';
  newRole?: UserRole | null;
  rationale?: string | null;
  decisionNote?: string | null;
}

export interface BulkDecideAccessReviewItemsResponse {
  reviewId: string;
  decision: Exclude<AccessReviewItemDecision, 'pending'>;
  updatedCount: number;
  skippedCount: number;
  revokedKeysCount: number;
  revokedDevicesCount: number;
  skipped: Array<{ itemId: string; reason: string }>;
  review: AccessReviewCampaign | null;
}

export interface PaginatedServiceAccountsResponse {
  serviceAccounts: ServiceAccount[];
  items: ServiceAccount[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface PaginatedAdminApiTokensResponse {
  tokens: AdminApiToken[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ---------------------------------------------------------------------------
// (o) Push-Down Deep-Dive Analytics Contracts (10k-User SQL/BigQuery Rollups)
// ---------------------------------------------------------------------------

/** Canonical push-down query filter shared across all deep-dive analytics queries. */
export interface DeepDiveFilter {
  sinceIso: string;
  untilIso?: string;
  orgId?: string;
  buId?: string;
  teamId?: string;
  userId?: string;
  provider?: string;
  modelId?: string;
  clientSurface?: string;
  repoSlug?: string;
  projectTag?: string;
  workflowType?: string;
  search?: string;
  sortBy?: string;
  page?: number;
  pageSize?: number;
}

export interface DeepDiveScopeSummary {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  clamped?: boolean;
}

// 1. Sessions Deep-Dive (GET /api/v1/analytics/deep-dive/sessions)
export interface DeepDiveSessionRow {
  conversationId: string;
  userId: string;
  userEmail: string;
  displayName: string;
  orgId: string;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  startedAt: string;
  lastEventAt: string;
  durationSec: number;
  turnsCount: number;
  toolCallCount: number;
  totalUsd: number;
  cacheSavingsUsd: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  downgradedCount: number;
  blockedCount: number;
  errorCount: number;
  primaryModel: string;
  modelsUsed: string[];
  clientSurface: string;
  repoSlug: string | null;
  projectTag: string | null;
  workflowType: FinOpsWorkflowType | string | null;
  terminationReason?: string | null;
  sampleTraceId?: string | null;
}

export interface DeepDiveSessionsResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  summary: {
    totalSessions: number;
    totalTurns: number;
    totalSpendUsd: number;
    totalTokens: number;
    avgCostPerSessionUsd: number;
    avgTurnsPerSession: number;
    medianCostPerSessionUsd?: number | null;
    p95CostPerSessionUsd?: number | null;
    unattributedRequestsCount?: number;
  };
  items: DeepDiveSessionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// 2. Attribution Deep-Dive (GET /api/v1/analytics/deep-dive/attribution)
export type AttributionDimension = 'repo' | 'project' | 'workflow';

export interface DeepDiveAttributionRow {
  dimension: AttributionDimension;
  key: string;
  label: string;
  isUnattributed: boolean;
  totalUsd: number;
  sharePct: number;
  requestCount: number;
  sessionCount: number;
  activeUsersCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  cacheHitRatePct: number;
  cacheSavingsUsd: number;
  downgradedCount: number;
  blockedCount: number;
  avgCostPerRequestUsd: number;
  topModel: string | null;
  topTeamName?: string | null;
}

export interface DeepDiveWorkflowTrendPoint {
  date: string;
  totalUsd: number;
  interactiveIdeUsd: number;
  ciAgentUsd: number;
  backgroundSubagentUsd: number;
  apiUsd: number;
  unattributedUsd: number;
  totalRequests: number;
  byWorkflow?: Record<string, number>;
}

export interface DeepDiveAttributionResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  dimension: AttributionDimension;
  coverage: {
    totalRequests: number;
    totalSpendUsd: number;
    repoTaggedRequests: number;
    repoTaggedSpendUsd: number;
    repoCoveragePct: number;
    projectTaggedRequests: number;
    projectTaggedSpendUsd: number;
    projectCoveragePct: number;
    workflowTaggedRequests: number;
    workflowTaggedSpendUsd: number;
    workflowCoveragePct: number;
  };
  byRepo: DeepDiveAttributionRow[];
  byProject: DeepDiveAttributionRow[];
  byWorkflow: DeepDiveAttributionRow[];
  workflowTrend: DeepDiveWorkflowTrendPoint[];
  items: DeepDiveAttributionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// 3. Governance Deep-Dive (GET /api/v1/analytics/deep-dive/governance)
export interface DowngradeTransitionRow {
  requestedModel: string;
  requestedDisplayName?: string;
  servedModel: string;
  servedDisplayName?: string;
  requestCount: number;
  sharePct: number;
  uniqueUsers: number;
  actualUsd: number;
  estimatedSavingsUsd: number;
  triggeredScope: EnforcementScope | string | null;
}

export interface ScopeActionRow {
  triggeredScope: string;
  budgetAction: BudgetDecision;
  requestCount: number;
  sharePct: number;
  uniqueUsers: number;
  totalUsd: number;
}

export interface ErrorCodeParetoRow {
  errorCode: string;
  httpStatus: number | null;
  count: number;
  sharePct: number;
  cumulativePct: number;
  uniqueUsers: number;
  topModel: string | null;
  topSurface?: string | null;
}

export interface LongContextOffenderRow {
  userId: string;
  userEmail: string;
  displayName: string;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  longContextRequests: number;
  over200kRequests: number;
  over272kRequests: number;
  maxInputTokens: number;
  avgInputTokens: number;
  totalUsd: number;
  estimatedSurchargeUsd: number;
  topModel: string;
  sampleTraceId?: string | null;
}

export interface ThresholdBacktestResult {
  simulatedDailyCapUsd: number | null;
  simulatedMonthlyCapUsd: number | null;
  simulatedMaxInputTokens: number | null;
  simulatedMaxCostPerRequestUsd: number | null;
  totalRequestsEvaluated: number;
  totalUsersEvaluated: number;
  impactedRequestsCount: number;
  impactedRequestsPct: number;
  impactedUsersCount: number;
  impactedUsersPct: number;
  impactedSpendUsd: number;
  estimatedSavingsUsd: number;
  wouldDowngradeUsersCount?: number;
  wouldBlockUsersCount?: number;
}

export interface DeepDiveGovernanceRequestEnvelope {
  p50InputTokens: number;
  p95InputTokens: number;
  maxInputTokens: number;
  p95RequestUsd: number;
  maxRequestUsd: number;
  p95SchemaEstTokens: number;
  peakRpm: number;
  peakTpm: number;
}

export interface DeepDiveGovernanceResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  summary: {
    totalRequests: number;
    allowCount: number;
    downgradeCount: number;
    blockCount: number;
    blockedCount?: number;
    maskedCount?: number;
    errorCount: number;
    downgradeRatePct: number;
    blockRatePct: number;
    estimatedDowngradeSavingsUsd: number;
    longContextRequests: number;
    longContextSurchargeUsd: number;
    requestEnvelope?: DeepDiveGovernanceRequestEnvelope;
  };
  downgradeTransitions: DowngradeTransitionRow[];
  scopeActions: ScopeActionRow[];
  errorCodePareto: ErrorCodeParetoRow[];
  longContextOffenders: LongContextOffenderRow[];
  thresholdBacktest?: ThresholdBacktestResult | null;
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
}

// 4. Reliability & SLO Deep-Dive (GET /api/v1/analytics/deep-dive/reliability)
export interface SloDailyPoint {
  date: string;
  totalRequests: number;
  successCount: number;
  clientErrorCount: number;
  serverErrorCount: number;
  availabilityPct: number;
  errorRatePct: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgBudgetCheckMs: number | null;
  avgModelArmorMs: number | null;
}

export interface ModelReliabilityRow {
  modelId: string;
  displayName: string;
  provider: ModelProvider | string;
  requestCount: number;
  successCount: number;
  error4xxCount: number;
  error5xxCount: number;
  availabilityPct: number;
  errorRatePct: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgTokensPerSec?: number | null;
  totalUsd: number;
}

export interface SurfaceReliabilityRow {
  clientSurface: string;
  requestCount: number;
  uniqueUsers: number;
  availabilityPct: number;
  errorRatePct: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  totalUsd: number;
}

export interface DeepDiveReliabilityResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  dataUnavailable?: boolean;
  dataUnavailableReason?: string | null;
  degraded?: boolean;
  sourceHealth?: TelemetrySourceHealth[];
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  sloTargetPct: number;
  summary: {
    totalRequests: number;
    successCount: number;
    error4xxCount: number;
    error5xxCount: number;
    availabilityPct: number;
    errorRatePct: number;
    errorBudgetRemainingPct: number;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p99LatencyMs: number | null;
    p50TtftMs: number | null;
    p95TtftMs: number | null;
    avgBudgetCheckMs: number | null;
    p95BudgetCheckMs: number | null;
    avgModelArmorMs: number | null;
    p95ModelArmorMs: number | null;
  };
  sloDaily: SloDailyPoint[];
  byModel: ModelReliabilityRow[];
  bySurface: SurfaceReliabilityRow[];
  errorCodes?: ErrorCodeParetoRow[];
}

// 5. Cohort Retention & Seat Breakeven (GET /api/v1/analytics/deep-dive/cohorts)
export interface CohortRow {
  cohortKey: string;
  cohortLabel: string;
  cohortSize: number;
  activeCounts: number[];
  retentionPct: number[];
  avgSpendUsd: number;
  totalSpendUsd: number;
}

export interface StickinessPoint {
  date: string;
  dau: number;
  wau: number;
  mau: number;
  dauMauRatioPct: number;
  dauWauRatioPct: number;
}

export interface SeatBreakevenBin {
  id: string;
  label: string;
  minUsd: number;
  maxUsd: number | null;
  userCount: number;
  userSharePct: number;
  totalSpendUsd: number;
  isBelowSeatPrice: boolean;
}

export interface CohortRetentionResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  granularity: 'week' | 'month';
  seatBenchmarkUsd: number;
  summary: {
    provisionedUsers: number;
    activeUsers: number;
    avgDau: number;
    avgWau: number;
    mau: number;
    stickinessPct: number;
    usersBelowSeatBreakeven: number;
    usersAboveSeatBreakeven: number;
    paygVsSeatSavingsUsd: number;
    medianRetentionPeriod1Pct: number | null;
  };
  cohorts: CohortRow[];
  stickiness: StickinessPoint[];
  seatBreakevenBins: SeatBreakevenBin[];
}

// 6. Budget Runway Deep-Dive (GET /api/v1/analytics/deep-dive/runway)
export type BudgetRunwayRisk = 'exhausted' | 'critical' | 'warning' | 'healthy' | 'uncapped';

export interface BudgetRunwayRow {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  parentId: string | null;
  parentName?: string | null;
  costCenter?: string | null;
  mtdSpendUsd: number;
  baseLimitUsd: number;
  activeTopupUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped: boolean;
  utilizationPct: number;
  downgradePct: number;
  hardStopPct: number;
  enforcementMode: BudgetEnforcementMode;
  status: BudgetStatus;
  risk: BudgetRunwayRisk;
  dailyBurnRateUsd: number;
  trailing7dBurnRateUsd: number;
  remainingUsd: number | null;
  projectedEomUsd: number;
  projectedOverrunUsd: number;
  daysToDowngrade: number | null;
  daysToHardStop: number | null;
  projectedDowngradeDate: string | null;
  projectedHardStopDate: string | null;
  activeUsersCount: number;
  requestCount: number;
}

export interface BudgetRunwayResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  billingMonth: string;
  daysElapsed: number;
  daysRemaining: number;
  daysInMonth: number;
  scope: DeepDiveScopeSummary;
  targetScopeType: ScopeType;
  summary: {
    totalScopes: number;
    exhaustedCount: number;
    criticalCount: number;
    warningCount: number;
    healthyCount: number;
    uncappedCount: number;
    totalMtdSpendUsd: number;
    totalEffectiveLimitUsd: number;
    totalProjectedEomUsd: number;
    totalProjectedOverrunUsd: number;
  };
  items: BudgetRunwayRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// 7. Side-by-Side Scope Comparison (GET /api/v1/analytics/deep-dive/compare)
export interface CompareScopeScorecard {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  costCenter: string | null;
  totalUsd: number;
  effectiveLimitUsd: number | null;
  monthlyUncapped?: boolean;
  utilizationPct: number | null;
  requestCount: number;
  activeUsersCount: number;
  provisionedUsersCount: number;
  adoptionRatePct: number;
  avgCostPerActiveUserUsd: number;
  avgCostPerRequestUsd: number;
  totalTokens: number;
  blendedUsdPer1mTokens: number;
  cacheHitRatePct: number;
  cacheSavingsUsd: number;
  thinkingCostSharePct: number;
  frontierSharePct: number;
  downgradedCount: number;
  blockedCount: number;
  errorRatePct: number;
  p95LatencyMs: number | null;
  topModel: string | null;
}

export interface CompareScopeSeries {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  dailyUsd: number[];
  dailyRequests: number[];
  dailyActiveUsers: number[];
  dailyCacheHitPct: number[];
}

export interface CompareScopesResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  days: string[];
  scorecards: CompareScopeScorecard[];
  series: CompareScopeSeries[];
}

// 8. Tool & Agent Deep-Dive Diagnostics (GET /api/v1/analytics/tools/deep-dive)
export interface McpQuadrantPoint {
  mcpServer: string;
  invocations: number;
  uniqueUsers: number;
  distinctTools: number;
  errorCount: number;
  errorRatePct: number;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  avgResultEstTokens: number;
  totalResultEstTokens: number;
  attributedUsd: number;
  quadrant: 'high_value' | 'noisy_bottleneck' | 'niche_reliable' | 'watch_list';
}

export interface ToolErrorCodeRow {
  errorCode: string;
  toolName: string;
  toolCategory: ToolCategory;
  mcpServer: string | null;
  status: ToolExecutionStatus;
  count: number;
  sharePct: number;
  uniqueUsers: number;
  lastSeenAt: string | null;
}

export interface ToolRetryLoopRow {
  conversationId: string;
  userId: string;
  userEmail: string;
  displayName: string;
  teamId: string;
  teamName: string;
  toolName: string;
  mcpServer: string | null;
  attempts: number;
  errorCount: number;
  errorRatePct: number;
  firstTs: string;
  lastTs: string;
  attributedUsd: number;
  resultEstTokens: number;
}

export interface ToolSchemaBloatRow {
  groupKey: string;
  label: string;
  groupType: 'surface' | 'model' | 'team' | 'user' | 'mcp_server';
  requestCount: number;
  avgDeclaredTools: number;
  maxDeclaredTools: number;
  avgSchemaEstTokens: number;
  p95SchemaEstTokens: number | null;
  totalSchemaEstTokens: number;
  estimatedSchemaTaxUsd: number;
}

export interface LanguageUsageRow {
  language: string;
  invocations: number;
  sharePct: number;
  uniqueUsers: number;
  errorCount: number;
  errorRatePct: number;
  attributedUsd: number;
  avgDurationMs: number | null;
}

export interface TerminationReasonRow {
  terminationReason: string;
  turnCount: number;
  sharePct: number;
  uniqueUsers: number;
  avgGeneratorInvocations: number | null;
  avgDurationMs: number | null;
  attributedUsd: number;
}

export interface ModelToolMatrixCell {
  modelId: string;
  displayName?: string;
  toolCategory: ToolCategory;
  toolName?: string | null;
  invocations: number;
  errorCount: number;
  errorRatePct: number;
  avgDurationMs: number | null;
  attributedUsd: number;
}

export interface ClientTelemetryCoverage {
  totalActiveToolUsers: number;
  gatewayWireUsers: number;
  clientOtlpUsers: number;
  otlpUserCoveragePct: number;
  gatewayWireEvents: number;
  clientOtlpEvents: number;
  deduplicatedEvents: number;
  coalesceOverlapPct: number;
  bySurface: Array<{
    clientSurface: string;
    clientVersion: string;
    gatewayWireEvents: number;
    clientOtlpEvents: number;
    uniqueUsers: number;
    otlpCoveragePct: number;
  }>;
}

export interface ToolDeepDiveDiagnosticsResponse {
  generatedAt: string;
  timezone: string;
  source: 'bigquery' | 'sql';
  range: UsageTimeRange;
  month: string | null;
  sinceIso: string;
  untilIso?: string | null;
  scope: DeepDiveScopeSummary;
  coverage: ClientTelemetryCoverage;
  mcpQuadrant: McpQuadrantPoint[];
  toolErrorCodes: ToolErrorCodeRow[];
  retryLoops: ToolRetryLoopRow[];
  schemaBloat: ToolSchemaBloatRow[];
  languageUsage: LanguageUsageRow[];
  terminationReasons: TerminationReasonRow[];
  modelToolMatrix: ModelToolMatrixCell[];
}

// ---------------------------------------------------------------------------
// Live Cap-Status Monitor (`GET /api/v1/budgets/cap-status`)
// ---------------------------------------------------------------------------

export interface LiveCapUserEntry {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  buId: string;
  buName: string;
  teamId: string;
  teamName: string;
  status: BudgetStatus;
  effectiveStatus: BudgetStatus;
  limitingScope: EnforcementScope | null;
  dailySpendUsd: number;
  dailyInflightUsd: number;
  dailyLimitUsd: number | null;
  dailyUtilizationPct: number | null;
  monthlySpendUsd: number;
  monthlyLimitUsd: number;
  monthlyUncapped: boolean;
  monthlyUtilizationPct: number;
  activeTopupUsd: number;
  topupExpiresAt: string | null;
  lastBlockAt: string | null;
  lastBlockErrorCode: string | null;
  lastBlockScope: string | null;
  lastBlockCategory: BlockCategory | null;
  lastBlockReason: string | null;
  pendingRequestId: string | null;
  pendingRequestedUsd: number | null;
  limitingScopeName?: string | null;
  limitingScopePct?: number | null;
  personalUtilizationPct?: number | null;
  personalStatus?: BudgetStatus;
}

export interface LiveCapPoolEntry {
  scopeType: 'org' | 'bu' | 'team';
  scopeId: string;
  scopeName: string;
  parentName: string | null;
  status: BudgetStatus;
  monthlySpendUsd: number;
  inflightUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped: boolean;
  utilizationPct: number;
  activeTopupUsd: number;
  topupExpiresAt: string | null;
  affectedUserCount: number;
  memberCount?: number;
  pendingRequestId: string | null;
  pendingRequestedUsd: number | null;
}

export interface LiveCapStatusCounts {
  blockedUsers: number;
  downgradedUsers: number;
  nearCapUsers: number;
  constrainedPools: number;
  pendingRequests: number;
  totalActiveUsers: number;
  personalNearCapCount?: number;
  personalDowngradedCount?: number;
  personalAtCapCount?: number;
  sharedPoolsNearCapCount?: number;
  sharedPoolsDowngradedCount?: number;
  sharedPoolsAtCapCount?: number;
}

export interface LiveCapStatusResponse {
  updatedAt: string;
  counts: LiveCapStatusCounts;
  users: LiveCapUserEntry[];
  pools: LiveCapPoolEntry[];
  sharedPools?: LiveCapPoolEntry[];
}
