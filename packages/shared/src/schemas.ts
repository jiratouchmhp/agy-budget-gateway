/**
 * Zod validation schemas for all Antigravity Enterprise Governance API inputs,
 * entities, and responses. Enforces strict runtime validation across `@agy/api`
 * and type-safe form/response contracts in `@agy/web`.
 */

import { z } from 'zod';
import { DEFAULT_BUDGET_THRESHOLDS, DEFAULT_DOWNGRADE_MAP } from './pricing.js';

// ---------------------------------------------------------------------------
// Core Enum Schemas
// ---------------------------------------------------------------------------

export const IdpProviderSchema = z.enum(['entra_id', 'gcp_cloud_identity']);

export const UserRoleSchema = z.enum([
  'developer',
  'team_manager',
  'bu_admin',
  'org_admin',
  'finops_viewer',
]);

export const UserStatusSchema = z.enum(['active', 'suspended', 'offboarded']);

export const ScopeTypeSchema = z.enum(['org', 'bu', 'team', 'user']);

export const EnforcementScopeSchema = z.enum([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

export const TopUpScopeTypeSchema = z.enum(['user', 'team', 'bu']);

export const BudgetStatusSchema = z.enum(['healthy', 'alert', 'downgraded', 'blocked']);

export const BudgetDecisionSchema = z.enum(['ALLOW', 'DOWNGRADE', 'BLOCK']);

export const ModelProviderSchema = z.enum(['google', 'anthropic', 'openai', 'xai']);

export const ModelTierSchema = z.enum(['flash_lite', 'flash', 'pro', 'frontier']);

export const ModelArmorModeSchema = z.enum(['enforce_mask', 'observe_only', 'disabled']);

export const ModelArmorVerdictSchema = z.enum(['PASS', 'MASKED', 'BLOCKED']);

export const TopUpStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

export const AuthPhaseSchema = z.enum(['phase1_portal', 'phase2_broker']);

export const ReconciliationStatusSchema = z.enum([
  'RECONCILED',
  'PENDING_BILLING_EXPORT',
  'MISSING_BILLING_DATA',
  'RATE_DRIFT_REVIEW',
]);

export const TraceSpanStatusSchema = z.enum(['ok', 'warning', 'error']);

export const AlertActionTakenSchema = z.enum(['NOTIFY', 'DOWNGRADE', 'BLOCK']);

const SlugIdSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'Must contain only alphanumeric characters, ".", "_", or "-"');

const OptionalNullableUrlSchema = z
  .union([
    z.literal(''),
    z.null(),
    z.string().trim().url('Must be a valid http(s) URL').refine(
      (u) => u.startsWith('https://') || u.startsWith('http://'),
      'URL must start with http:// or https://',
    ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableEmailSchema = z
  .union([z.literal(''), z.null(), z.string().trim().email()])
  .transform((val) => (val === '' ? null : val));

// ---------------------------------------------------------------------------
// (a) Organizational Hierarchy CRUD Schemas
// ---------------------------------------------------------------------------

export const OrganizationSchema = z.object({
  orgId: z.string().min(1),
  name: z.string().min(1),
  costCenter: z.string().nullable(),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const BusinessUnitSchema = z.object({
  buId: z.string().min(1),
  orgId: z.string().min(1),
  name: z.string().min(1),
  costCenter: z.string().nullable(),
  buAdminEmail: z.string().email().nullable(),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const TeamSchema = z.object({
  teamId: z.string().min(1),
  buId: z.string().min(1),
  orgId: z.string().min(1),
  name: z.string().min(1),
  managerEmail: z.string().email(),
  litellmTeamId: z.string().nullable(),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const UserSchema = z.object({
  userId: z.string().min(1),
  idpProvider: IdpProviderSchema,
  idpSubject: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1),
  orgId: z.string().min(1),
  buId: z.string().min(1),
  teamId: z.string().min(1),
  role: UserRoleSchema,
  status: UserStatusSchema,
  lastIdpSyncAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreateOrgInputSchema = z.object({
  orgId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(120),
  costCenter: z.string().trim().max(64).nullable().optional(),
  monthlyUsdLimit: z.number().min(0).max(10_000_000).optional(),
});

export const UpdateOrgInputSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  costCenter: z.string().trim().max(64).nullable().optional(),
  active: z.boolean().optional(),
});

export const CreateBUInputSchema = z.object({
  buId: SlugIdSchema.optional(),
  orgId: z.string().trim().min(1),
  name: z.string().trim().min(2).max(120),
  costCenter: z.string().trim().max(64).nullable().optional(),
  buAdminEmail: OptionalNullableEmailSchema.optional(),
  monthlyUsdLimit: z.number().min(0).max(5_000_000).optional(),
});

export const UpdateBUInputSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  costCenter: z.string().trim().max(64).nullable().optional(),
  buAdminEmail: OptionalNullableEmailSchema.optional(),
  active: z.boolean().optional(),
});

export const CreateTeamInputSchema = z.object({
  teamId: SlugIdSchema.optional(),
  orgId: z.string().trim().min(1),
  buId: z.string().trim().min(1),
  name: z.string().trim().min(2).max(120),
  managerEmail: z.string().trim().email(),
  litellmTeamId: z.string().trim().max(128).nullable().optional(),
  monthlyUsdLimit: z.number().min(0).max(1_000_000).optional(),
});

export const UpdateTeamInputSchema = z.object({
  buId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(2).max(120).optional(),
  managerEmail: z.string().trim().email().optional(),
  litellmTeamId: z.string().trim().max(128).nullable().optional(),
  active: z.boolean().optional(),
});

export const CreateUserInputSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().min(2).max(120),
  orgId: z.string().trim().min(1),
  buId: z.string().trim().min(1),
  teamId: z.string().trim().min(1),
  role: UserRoleSchema.default('developer'),
  status: UserStatusSchema.default('active'),
  idpProvider: IdpProviderSchema.default('entra_id'),
  idpSubject: z.string().trim().min(1).max(200).optional(),
  monthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  dailyUsdLimit: z.number().min(0).max(100_000).nullable().optional(),
});

export const UpdateUserInputSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1).optional(),
  role: UserRoleSchema.optional(),
  status: UserStatusSchema.optional(),
});

// ---------------------------------------------------------------------------
// (b) Budget Policy CRUD Schemas
// ---------------------------------------------------------------------------

export const BudgetPolicySchema = z.object({
  policyId: z.string().min(1),
  scopeType: ScopeTypeSchema,
  scopeId: z.string().min(1),
  monthlyUsdLimit: z.number().min(0),
  dailyUsdLimit: z.number().min(0).nullable(),
  alertPct1: z.number().int().min(1).max(100),
  alertPct2: z.number().int().min(1).max(100),
  downgradePct: z.number().int().min(1).max(100),
  hardStopPct: z.number().int().min(1).max(100),
  downgradeMap: z.record(z.string(), z.string()),
  tempTopupUsd: z.number().min(0),
  tempTopupExpiresAt: z.string().nullable(),
  resetTimezone: z.string().min(1),
  updatedBy: z.string().nullable(),
  updatedAt: z.string(),
});

export const UpsertBudgetPolicyInputSchema = z
  .object({
    monthlyUsdLimit: z.number().min(0).max(10_000_000),
    dailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
    alertPct1: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct1),
    alertPct2: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct2),
    downgradePct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.downgradePct),
    hardStopPct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.hardStopPct),
    downgradeMap: z.record(z.string(), z.string()).default(() => ({ ...DEFAULT_DOWNGRADE_MAP })),
    tempTopupUsd: z.number().min(0).max(1_000_000).optional(),
    tempTopupExpiresAt: z.string().nullable().optional(),
    resetTimezone: z.string().trim().min(1).max(64).default('UTC'),
    updatedBy: z.string().trim().max(120).optional(),
  })
  .refine((val) => val.alertPct1 <= val.alertPct2, {
    message: 'alertPct1 must be less than or equal to alertPct2',
    path: ['alertPct2'],
  })
  .refine((val) => val.alertPct2 <= val.downgradePct, {
    message: 'alertPct2 must be less than or equal to downgradePct',
    path: ['downgradePct'],
  })
  .refine((val) => val.downgradePct <= val.hardStopPct, {
    message: 'downgradePct must be less than or equal to hardStopPct',
    path: ['hardStopPct'],
  });

export const ScopeBudgetMetricsSchema = z.object({
  policy: BudgetPolicySchema,
  monthlySpendUsd: z.number(),
  monthlySpendMicroUsd: z.number(),
  inflightUsd: z.number(),
  baseLimitUsd: z.number(),
  activeTopupUsd: z.number(),
  effectiveLimitUsd: z.number(),
  topupExpiresAt: z.string().nullable(),
  dailySpendUsd: z.number(),
  dailyLimitUsd: z.number().nullable(),
  utilizationPct: z.number(),
  dailyUtilizationPct: z.number().nullable(),
  status: BudgetStatusSchema,
  requestCount: z.number().int(),
  downgradedCount: z.number().int(),
  blockedCount: z.number().int(),
});

export const UserNodeSchema = UserSchema.omit({ status: true })
  .merge(ScopeBudgetMetricsSchema)
  .extend({
    userStatus: UserStatusSchema,
    activeKeyCount: z.number().int().min(0),
  });

export const TeamNodeSchema = TeamSchema.merge(ScopeBudgetMetricsSchema).extend({
  userCount: z.number().int().min(0),
  users: z.array(UserNodeSchema),
});

export const BusinessUnitNodeSchema = BusinessUnitSchema.merge(ScopeBudgetMetricsSchema).extend({
  teamCount: z.number().int().min(0),
  userCount: z.number().int().min(0),
  teams: z.array(TeamNodeSchema),
});

export const OrgNodeSchema = OrganizationSchema.merge(ScopeBudgetMetricsSchema).extend({
  buCount: z.number().int().min(0),
  teamCount: z.number().int().min(0),
  userCount: z.number().int().min(0),
  businessUnits: z.array(BusinessUnitNodeSchema),
});

export const HierarchyTreeResponseSchema = z.object({
  billingMonth: z.string(),
  generatedAt: z.string(),
  organizations: z.array(OrgNodeSchema),
  totals: z.object({
    totalUsers: z.number().int().min(0),
    activeUsers: z.number().int().min(0),
    suspendedUsers: z.number().int().min(0),
    offboardedUsers: z.number().int().min(0),
    healthyCount: z.number().int().min(0),
    alertCount: z.number().int().min(0),
    downgradedCount: z.number().int().min(0),
    blockedCount: z.number().int().min(0),
  }),
});

// ---------------------------------------------------------------------------
// (c) Model Catalog & Pricing CRUD Schemas
// ---------------------------------------------------------------------------

export const ModelCatalogEntrySchema = z.object({
  modelId: SlugIdSchema,
  displayName: z.string().trim().min(2).max(120),
  provider: ModelProviderSchema,
  tier: ModelTierSchema,
  enabled: z.boolean(),
  inputUsdPer1m: z.number().min(0).max(10_000),
  outputUsdPer1m: z.number().min(0).max(10_000),
  cachedInputUsdPer1m: z.number().min(0).max(10_000),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000),
  longContextThreshold: z.number().int().min(0).max(10_000_000),
  longContextMultiplier: z.number().min(1).max(20),
  downgradeTargetModelId: z.string().trim().min(1).nullable(),
  updatedAt: z.string().optional(),
});

export const CreateModelCatalogInputSchema = z.object({
  modelId: SlugIdSchema,
  displayName: z.string().trim().min(2).max(120),
  provider: ModelProviderSchema,
  tier: ModelTierSchema,
  enabled: z.boolean().default(true),
  inputUsdPer1m: z.number().min(0).max(10_000),
  outputUsdPer1m: z.number().min(0).max(10_000),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).default(0),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).default(0),
  longContextThreshold: z.number().int().min(0).max(10_000_000).default(200_000),
  longContextMultiplier: z.number().min(1).max(20).default(1.0),
  downgradeTargetModelId: z.string().trim().min(1).nullable().default(null),
});

export const UpdateModelCatalogInputSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  provider: ModelProviderSchema.optional(),
  tier: ModelTierSchema.optional(),
  enabled: z.boolean().optional(),
  inputUsdPer1m: z.number().min(0).max(10_000).optional(),
  outputUsdPer1m: z.number().min(0).max(10_000).optional(),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).optional(),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).optional(),
  longContextThreshold: z.number().int().min(0).max(10_000_000).optional(),
  longContextMultiplier: z.number().min(1).max(20).optional(),
  downgradeTargetModelId: z.string().trim().min(1).nullable().optional(),
});

// ---------------------------------------------------------------------------
// (d) Operations & Guardrail Settings CRUD Schemas
// ---------------------------------------------------------------------------

export const OpsSettingsSchema = z.object({
  modelArmorMode: ModelArmorModeSchema,
  modelArmorTemplateId: z.string().trim().min(1).max(128),
  failClosedOnRedisError: z.boolean(),
  slackWebhookUrl: z.string().nullable(),
  teamsWebhookUrl: z.string().nullable(),
  alertEmailRecipients: z.array(z.string().email()),
  defaultResetTimezone: z.string().trim().min(1).max(64),
  gatewayPublicHost: z.string().trim().min(1).max(256),
  controlPlaneHost: z.string().trim().min(1).max(256),
  promptAuditRetentionDays: z.number().int().min(1).max(3650),
  autoDowngradeEnabled: z.boolean(),
  updatedBy: z.string().nullable().optional(),
  updatedAt: z.string(),
});

export const UpdateOpsSettingsInputSchema = z.object({
  modelArmorMode: ModelArmorModeSchema.optional(),
  modelArmorTemplateId: z.string().trim().min(1).max(128).optional(),
  failClosedOnRedisError: z.boolean().optional(),
  slackWebhookUrl: OptionalNullableUrlSchema.optional(),
  teamsWebhookUrl: OptionalNullableUrlSchema.optional(),
  alertEmailRecipients: z.array(z.string().trim().email()).max(50).optional(),
  defaultResetTimezone: z.string().trim().min(1).max(64).optional(),
  gatewayPublicHost: z.string().trim().min(1).max(256).optional(),
  controlPlaneHost: z.string().trim().min(1).max(256).optional(),
  promptAuditRetentionDays: z.number().int().min(1).max(3650).optional(),
  autoDowngradeEnabled: z.boolean().optional(),
  updatedBy: z.string().trim().max(120).optional(),
});

// ---------------------------------------------------------------------------
// (e) Top-Up Workflow Schemas
// ---------------------------------------------------------------------------

export const TopUpRequestSchema = z.object({
  requestId: z.string().min(1),
  requesterUserId: z.string().min(1),
  requesterEmail: z.string().email(),
  requesterName: z.string(),
  scopeType: TopUpScopeTypeSchema,
  scopeId: z.string().min(1),
  scopeName: z.string(),
  requestedUsd: z.number().positive(),
  durationDays: z.number().int().min(1).max(31),
  justification: z.string(),
  status: TopUpStatusSchema,
  approverEmail: z.string().nullable(),
  decisionNote: z.string().nullable(),
  decidedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});

export const CreateTopUpInputSchema = z.object({
  requesterUserId: z.string().trim().min(1).optional(),
  scopeType: TopUpScopeTypeSchema,
  scopeId: z.string().trim().min(1),
  requestedUsd: z.number().positive().max(100_000),
  durationDays: z.number().int().min(1).max(31).default(7),
  justification: z.string().trim().min(5).max(500),
});

export const DecideTopUpInputSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  approverEmail: z.string().trim().email().optional(),
  decisionNote: z.string().trim().max(500).optional(),
});

export const EmergencyTopUpInputSchema = z.object({
  scopeType: ScopeTypeSchema,
  scopeId: z.string().trim().min(1),
  amountUsd: z.number().positive().max(500_000),
  durationDays: z.number().int().min(1).max(31).default(7),
  reason: z.string().trim().min(3).max(500).default('Emergency Ops budget top-up'),
  operatorEmail: z.string().trim().email().optional(),
});

// ---------------------------------------------------------------------------
// (f) Identity & Access Schemas
// ---------------------------------------------------------------------------

export const IdpConfigSchema = z.object({
  activeProvider: IdpProviderSchema,
  entraTenantId: z.string(),
  entraClientId: z.string(),
  entraIssuerUrl: z.string(),
  gcpClientId: z.string(),
  gcpDomain: z.string(),
  syncIntervalMinutes: z.number().int().min(1).max(1440),
  lastSyncAt: z.string().nullable(),
  autoOffboardEnabled: z.boolean(),
  updatedAt: z.string(),
});

export const UpdateIdpConfigInputSchema = z.object({
  activeProvider: IdpProviderSchema.optional(),
  entraTenantId: z.string().trim().min(1).max(128).optional(),
  entraClientId: z.string().trim().min(1).max(128).optional(),
  entraIssuerUrl: z.string().trim().url().optional(),
  gcpClientId: z.string().trim().min(1).max(256).optional(),
  gcpDomain: z.string().trim().min(1).max(128).optional(),
  syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  autoOffboardEnabled: z.boolean().optional(),
});

export const IdpGroupMappingSchema = z.object({
  mappingId: z.string().min(1),
  idpProvider: IdpProviderSchema,
  idpGroupId: z.string().min(1),
  idpGroupName: z.string().min(1),
  orgId: z.string().min(1),
  buId: z.string().min(1),
  buName: z.string().optional(),
  teamId: z.string().min(1),
  teamName: z.string().optional(),
  assignedRole: UserRoleSchema,
  priority: z.number().int().min(1).max(1000),
  createdAt: z.string().optional(),
});

export const CreateIdpGroupMappingInputSchema = z.object({
  idpProvider: IdpProviderSchema,
  idpGroupId: z.string().trim().min(2).max(200),
  idpGroupName: z.string().trim().min(2).max(150),
  orgId: z.string().trim().min(1),
  buId: z.string().trim().min(1),
  teamId: z.string().trim().min(1),
  assignedRole: UserRoleSchema.default('developer'),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const UpdateIdpGroupMappingInputSchema = z.object({
  idpGroupName: z.string().trim().min(2).max(150).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1).optional(),
  assignedRole: UserRoleSchema.optional(),
  priority: z.number().int().min(1).max(1000).optional(),
});

export const IssuedKeySchema = z.object({
  keyId: z.string().min(1),
  userId: z.string().min(1),
  userEmail: z.string().email().optional(),
  keyPrefix: z.string().min(4),
  litellmKeyHash: z.string().min(1),
  keyAlias: z.string().min(1),
  authPhase: AuthPhaseSchema,
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedReason: z.string().nullable(),
  createdAt: z.string(),
});

export const IssueKeyInputSchema = z.object({
  userId: z.string().trim().min(1),
  alias: z.string().trim().min(2).max(120).optional(),
  durationDays: z.number().int().min(1).max(90).default(30),
});

export const TokenExchangeInputSchema = z.object({
  oidcToken: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
  email: z.string().trim().email().optional(),
  idpProvider: IdpProviderSchema.optional(),
});

export const RevokeUserInputSchema = z.object({
  reason: z.string().trim().min(2).max(250).default('admin_manual_revocation'),
  offboard: z.boolean().default(true),
});

// ---------------------------------------------------------------------------
// (g) Observability, Overview Stats & Live Gateway Simulation Schemas
// ---------------------------------------------------------------------------

export const FinOpsEventSchema = z.object({
  eventId: z.string(),
  requestId: z.string(),
  traceId: z.string(),
  eventTs: z.string(),
  orgId: z.string(),
  buId: z.string(),
  teamId: z.string(),
  userId: z.string(),
  userEmail: z.string(),
  clientSurface: z.string(),
  requestedModel: z.string(),
  servedModel: z.string(),
  provider: ModelProviderSchema,
  budgetAction: BudgetDecisionSchema,
  triggeredScope: EnforcementScopeSchema.nullable(),
  wasDowngraded: z.boolean(),
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  thinkingTokens: z.number().int().min(0),
  costMicroUsd: z.number().int().min(0),
  estimatedUsd: z.number().min(0),
  cacheSavingsUsd: z.number().min(0),
  latencyMs: z.number().int().min(0),
  httpStatus: z.number().int(),
});

export const SocAuditEventSchema = z.object({
  auditId: z.string(),
  requestId: z.string(),
  traceId: z.string(),
  eventTs: z.string(),
  userEmail: z.string(),
  buId: z.string(),
  teamId: z.string(),
  servedModel: z.string(),
  modelArmorVerdict: ModelArmorVerdictSchema,
  detectedFindings: z.array(z.string()),
  redactedPromptJson: z.string(),
  redactedResponseText: z.string(),
  clientIpHash: z.string().nullable(),
});

export const TraceSpanSchema = z.object({
  spanId: z.string(),
  traceId: z.string(),
  parentSpanId: z.string().nullable(),
  name: z.string(),
  service: z.string(),
  startOffsetMs: z.number().min(0),
  durationMs: z.number().min(0),
  status: TraceSpanStatusSchema,
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export const BudgetAlertEventSchema = z.object({
  alertId: z.string(),
  eventTs: z.string(),
  scopeType: EnforcementScopeSchema,
  scopeId: z.string(),
  scopeName: z.string(),
  thresholdPct: z.number().int().min(1).max(100),
  actualPct: z.number(),
  spendUsd: z.number(),
  effectiveLimitUsd: z.number(),
  requestedModel: z.string(),
  actionTaken: AlertActionTakenSchema,
  userEmail: z.string().nullable(),
  acknowledged: z.boolean(),
});

export const DailySpendPointSchema = z.object({
  date: z.string(),
  firstPartyUsd: z.number(),
  thirdPartyUsd: z.number(),
  cacheSavingsUsd: z.number(),
  totalUsd: z.number(),
  requestCount: z.number().int().min(0),
});

export const ModelSpendBreakdownSchema = z.object({
  modelId: z.string(),
  displayName: z.string(),
  provider: ModelProviderSchema,
  tier: ModelTierSchema,
  isFirstParty: z.boolean(),
  requestCount: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  cachedTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  spendUsd: z.number(),
  sharePct: z.number(),
});

export const BillingReconciliationRowSchema = z.object({
  usageDate: z.string(),
  gatewayEstimatedUsd: z.number(),
  gcpBilledNetUsd: z.number().nullable(),
  varianceUsd: z.number().nullable(),
  variancePct: z.number().nullable(),
  status: ReconciliationStatusSchema,
});

export const OverviewStatsSchema = z.object({
  billingMonth: z.string(),
  generatedAt: z.string(),
  kpis: z.object({
    monthlySpendUsd: z.number(),
    orgMonthlyLimitUsd: z.number(),
    orgUtilizationPct: z.number(),
    activeDowngradesCount: z.number().int().min(0),
    activeBlocksCount: z.number().int().min(0),
    pendingTopupsCount: z.number().int().min(0),
    cacheSavingsUsd: z.number(),
    cacheHitRatePct: z.number(),
    totalRequestsMonth: z.number().int().min(0),
    reconciliationStatus: ReconciliationStatusSchema,
    reconciliationDriftPct: z.number(),
  }),
  dailySeries: z.array(DailySpendPointSchema),
  modelBreakdown: z.array(ModelSpendBreakdownSchema),
  reconciliationRows: z.array(BillingReconciliationRowSchema),
  recentAlerts: z.array(BudgetAlertEventSchema),
  pendingTopups: z.array(TopUpRequestSchema),
});

export const ScopeCheckSnapshotSchema = z.object({
  scope: EnforcementScopeSchema,
  scopeId: z.string(),
  scopeName: z.string(),
  spendBeforeUsd: z.number(),
  spendAfterUsd: z.number(),
  effectiveLimitUsd: z.number(),
  pctBefore: z.number(),
  pctAfter: z.number(),
  status: BudgetStatusSchema,
});

export const GatewaySimulateRequestSchema = z.object({
  userId: z.string().trim().min(1),
  apiKey: z.string().trim().min(1).optional(),
  modelId: z.string().trim().min(1),
  prompt: z.string().min(1).max(32_000),
  simulatedInputTokens: z.number().int().min(1).max(2_000_000).optional(),
  simulatedCachedTokens: z.number().int().min(0).max(2_000_000).optional(),
  simulatedOutputTokens: z.number().int().min(1).max(256_000).optional(),
  simulatedThinkingTokens: z.number().int().min(0).max(128_000).optional(),
  clientSurface: z.string().trim().max(64).default('simulator'),
  stream: z.boolean().default(true),
});

export const GatewaySimulateResultSchema = z.object({
  requestId: z.string(),
  traceId: z.string(),
  httpStatus: z.number().int(),
  budgetAction: BudgetDecisionSchema,
  triggeredScope: EnforcementScopeSchema.nullable(),
  requestedModel: z.string(),
  servedModel: z.string(),
  wasDowngraded: z.boolean(),
  responseHeaders: z.record(z.string(), z.string()),
  modelArmorVerdict: ModelArmorVerdictSchema,
  detectedFindings: z.array(z.string()),
  redactedPrompt: z.string(),
  responseText: z.string(),
  errorMessage: z.string().nullable(),
  usage: z.object({
    inputTokens: z.number().int().min(0),
    cachedInputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    thinkingTokens: z.number().int().min(0),
    costMicroUsd: z.number().int().min(0),
    estimatedUsd: z.number().min(0),
    cacheSavingsUsd: z.number().min(0),
  }),
  latencyMs: z.number().int().min(0),
  scopes: z.array(ScopeCheckSnapshotSchema),
  alertsEmitted: z.array(BudgetAlertEventSchema),
  spans: z.array(TraceSpanSchema),
});

// ---------------------------------------------------------------------------
// Query String Filter Schemas (for Control Plane REST Routes)
// ---------------------------------------------------------------------------

export const FinOpsLogsQuerySchema = z.object({
  buId: z.string().trim().optional(),
  teamId: z.string().trim().optional(),
  userId: z.string().trim().optional(),
  modelId: z.string().trim().optional(),
  budgetAction: BudgetDecisionSchema.optional(),
  search: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const SocLogsQuerySchema = z.object({
  buId: z.string().trim().optional(),
  verdict: ModelArmorVerdictSchema.optional(),
  search: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const TopUpsQuerySchema = z.object({
  status: TopUpStatusSchema.optional(),
  scopeType: TopUpScopeTypeSchema.optional(),
});
