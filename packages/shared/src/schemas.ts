/**
 * Zod validation schemas for all Antigravity Enterprise Governance API inputs,
 * entities, and responses. Enforces strict runtime validation across `@agy/api`
 * and type-safe form/response contracts in `@agy/web`.
 */

import { z } from 'zod';
import { ADMIN_CHANGE_KINDS } from './adminChanges.js';
import { NO_DOWNGRADE_SENTINEL } from './memberAllowance.js';
import { EFFORT_LEVELS, normalizeEffortLevels } from './modelEffort.js';
import { MODEL_LIMIT_BOUNDS, modelLimitsConflict } from './modelLimits.js';
import { DEFAULT_BUDGET_THRESHOLDS } from './pricing.js';
import type {
  AntigravityAdminSafetySettings,
  LaptopSafetyMcpAllowlist,
  LaptopSafetyMcpLocalServer,
  LaptopSafetyMcpRemoteServer,
  LaptopSafetyPolicy,
} from './types.js';

// ---------------------------------------------------------------------------
// Core Enum Schemas
// ---------------------------------------------------------------------------

export const IdpProviderSchema = z.enum([
  'gcp_cloud_identity',
  'entra_id',
  'generic_oidc',
  'saml_sso',
  'standalone_local',
  'self_serve',
]);

export const AuthModeSchema = z.enum([
  'gcp_identity',
  'oidc_sso',
  'local_pilot',
  'self_serve',
  'dev_open',
]);

export const AuthPostureModeSchema = z.enum([
  'platform_only',
  'hybrid',
  'idp_only',
  'iap_enforced',
]);

export const AuthMethodSchema = z.enum([
  'password',
  'oidc',
  'saml',
  'iap',
  'partner_sso',
  'break_glass',
  'pat',
]);

export const AuthLoginMethodProtocolSchema = z.enum(['oidc', 'saml', 'iap']);

export const AuthDiscoverStrategySchema = z.enum(['sso', 'local', 'choose']);

export const EmailTransportSchema = z.enum(['smtp', 'webhook', 'none']);

export const UnmappedUserPolicySchema = z.enum(['deny', 'jit_default_team']);

export const IdpRoleManagementModeSchema = z.enum(['platform_managed', 'idp_group_mapped']);

export const IdpSyncModeSchema = z.enum([
  'directory_api_live',
  'jit_claims_only',
  'standalone_local',
]);

export const AccountLinkingPolicySchema = z.enum(['verified_email', 'strict_per_source']);

export const MultiIdpConflictPolicySchema = z.enum([
  'source_priority',
  'highest_privilege',
  'manual_review',
]);

export const CrossSourceOffboardPolicySchema = z.enum([
  'primary_authoritative',
  'all_sources_absent',
]);

export const IdpLiveTestStatusSchema = z.enum(['passed', 'warning', 'failed']);

export const IdpLiveTestSeveritySchema = z.enum(['critical', 'warning', 'info']);

export const IdpLiveTestCheckStatusSchema = z.enum(['pass', 'warn', 'fail', 'skipped']);

export const IdpOverallStatusSchema = z.enum([
  'connected',
  'action_required',
  'not_configured',
  'local_mode',
]);

export const UserIdentityLinkStatusSchema = z.enum(['active', 'unlinked', 'disabled_in_idp']);

export const IdpSyncPlannedActionTypeSchema = z.enum([
  'create',
  'update',
  'offboard',
  'reactivate',
  'skip_admin_suspended',
  'link_identity',
  'unlink_secondary_identity',
  'conflict_flagged',
]);

export const SeedModeSchema = z.enum(['bootstrap', 'demo', 'none']);

export const UserRoleSchema = z.enum([
  'developer',
  'team_manager',
  'bu_admin',
  'org_admin',
  'finops_viewer',
  'security_auditor',
]);

export const UserStatusSchema = z.enum(['active', 'suspended', 'offboarded']);

export const UserStatusSourceSchema = z.enum(['idp', 'admin']);

export const UserTeamMembershipTypeSchema = z.enum(['primary', 'secondary']);

export const UserTeamMembershipSourceSchema = z.enum(['manual', 'idp_group']);

export const DeleteImpactScopeTypeSchema = z.enum(['org', 'bu', 'team']);

export const DisplayCurrencySchema = z.enum(['USD', 'THB', 'SGD', 'IDR', 'JPY', 'AUD']);

export const BulkApplyDailyCapModeSchema = z.enum(['keep', 'set', 'remove']);

export const AllowanceSourceSchema = z.enum(['inherited', 'custom']);

export const EffectiveAllowanceSourceSchema = z.enum(['org', 'bu', 'team', 'custom']);

export const ScopeTypeSchema = z.enum(['org', 'bu', 'team', 'user']);

export const EnforcementScopeSchema = z.enum([
  'user_daily',
  'user_monthly',
  'team_monthly',
  'bu_monthly',
  'org_monthly',
]);

export const TopUpScopeTypeSchema = z.enum(['user', 'team', 'bu']);

export const TopUpTargetPeriodSchema = z.enum(['daily', 'monthly']);

export const BlockCategorySchema = z.enum([
  'budget',
  'rate_limit',
  'guardrail',
  'model_policy',
  'tool_policy',
  'system',
]);

export const BudgetStatusSchema = z.enum(['healthy', 'alert', 'downgraded', 'blocked']);

export const BudgetDecisionSchema = z.enum(['ALLOW', 'DOWNGRADE', 'BLOCK']);

export const BudgetEnforcementModeSchema = z.enum(['enforce', 'shadow']);

export const ModelProviderSchema = z.enum([
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
  'qwen',
  'aws_bedrock',
  'groq',
  'together',
  'openrouter',
  'ai21',
  'zai',
  'writer',
  'moonshot',
  'minimax',
  'vertex_partner',
]);

export const ModelProviderFilterSchema = z.enum([
  'all',
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
  'qwen',
  'aws_bedrock',
  'groq',
  'together',
  'openrouter',
  'ai21',
  'zai',
  'writer',
  'moonshot',
  'minimax',
  'vertex_partner',
]);

export const ModelGardenLaunchStageSchema = z.enum([
  'GA',
  'PUBLIC_PREVIEW',
  'PRIVATE_PREVIEW',
  'EXPERIMENTAL',
  'UNKNOWN',
]);

export const ModelGardenPricingSourceSchema = z.enum([
  'litellm_live',
  'catalog_override',
  'fallback_estimate',
]);

export const ModelGardenEnablementStatusSchema = z.enum([
  'ready_1p',
  'enabled',
  'needs_data_sharing',
  'needs_eula',
  'needs_partner_service',
  'unknown',
]);

export const ModelGardenDataSharingProviderSchema = z.enum(['ANTHROPIC']);

export const ModelGardenPricingHintsSourceSchema = z.enum(['gateway_litellm', 'fallback']);

export const EnableModelGardenStepStatusSchema = z.enum(['pass', 'warn', 'fail', 'skipped']);

export const EnableModelGardenStatusSchema = z.enum([
  'enabled',
  'already_enabled',
  'console_action_required',
  'permission_denied',
  'failed',
]);

export const ModelGardenEnablementActionCodeSchema = z.enum([
  'VERTEX_DATA_SHARING_REQUIRED',
  'VERTEX_EULA_REQUIRED',
  'VERTEX_PARTNER_SERVICE_DISABLED',
  'VERTEX_MODEL_ACCESS_UNAVAILABLE',
]);

export const ModelTierSchema = z.enum(['flash_lite', 'flash', 'pro', 'frontier']);

export const EffortLevelSchema = z.enum(EFFORT_LEVELS);

export const EffortLevelsOverrideSchema = z
  .array(EffortLevelSchema)
  .max(5)
  .transform((arr) => normalizeEffortLevels(arr) ?? [])
  .nullable()
  .optional();

// A constant and not a function, because the web build only leaves out constants that need Zod.
const modelLimitSchema = (name: string, { min, max }: { min: number; max: number }) => {
  const reason = `${name} must be a whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}.`;
  return z.number(reason).int(reason).min(min, reason).max(max, reason).nullable().optional();
};

export const ContextWindowTokensOverrideSchema = modelLimitSchema(
  'The context size',
  MODEL_LIMIT_BOUNDS.contextWindowTokens,
);
export const MaxOutputTokensOverrideSchema = modelLimitSchema(
  'The longest answer',
  MODEL_LIMIT_BOUNDS.maxOutputTokens,
);

export const CacheWriteUsdPer1mSchema = z
  .number()
  .min(0, 'Cache-write price must be at least 0.')
  .max(10_000, 'Cache-write price must be 10,000 or less.')
  .nullable()
  .optional();

const CACHE_WRITE_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const CACHE_WRITE_ISO_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function normalizeCacheWriteEffectiveAt(raw: string): string | null {
  const ymd = CACHE_WRITE_DATE_ONLY_REGEX.exec(raw);
  if (ymd) {
    if (!isValidCalendarYmd(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))) {
      return null;
    }
    return `${raw}T00:00:00Z`;
  }
  const iso = CACHE_WRITE_ISO_DATETIME_REGEX.exec(raw);
  if (!iso || !isValidCalendarYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]))) {
    return null;
  }
  const parsedMs = Date.parse(raw);
  if (Number.isNaN(parsedMs)) {
    return null;
  }
  return new Date(parsedMs).toISOString();
}

export const CacheWriteEffectiveAtSchema = z
  .union([z.null(), z.string().trim()])
  .transform((val, ctx): string | null => {
    if (val === null || val === '') return null;
    const normalized = normalizeCacheWriteEffectiveAt(val);
    if (normalized === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'Enter a valid date (YYYY-MM-DD) or ISO-8601 date and time with a timezone.',
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

function refuseModelLimitsConflict(
  model: Parameters<typeof modelLimitsConflict>[0],
  ctx: z.RefinementCtx,
) {
  const message = modelLimitsConflict(model);
  if (message) ctx.addIssue({ code: 'custom', message, path: ['maxOutputTokens'] });
}

export const ModelDeploymentBackendSchema = z.enum([
  'vertex_model_garden_maas',
  'vertex_dedicated_endpoint',
  'external_provider_key',
  'openai_compatible_custom',
]);

export const ModelWireProtocolSchema = z.enum(['genai', 'openai', 'anthropic']);

export const ModelLifecycleStatusSchema = z.enum(['draft', 'pilot', 'active', 'deprecated']);

export const ModelEgressBoundarySchema = z.enum(['in_perimeter_gcp', 'external_egress']);

export const ModelBillingReconciliationSchema = z.enum([
  'gcp_billing_export',
  'gateway_estimated_only',
]);

export const ModelRouteSyncStatusSchema = z.enum([
  'synced',
  'config_yaml',
  'drift_missing_in_gateway',
  'draft_not_routed',
  'offline',
]);

export const ProviderCredentialStorageModeSchema = z.enum([
  'gcp_adc_keyless',
  'gcp_secret_manager',
  'litellm_encrypted_vault',
]);

export const ProviderCredentialStatusSchema = z.enum([
  'verified',
  'unverified',
  'error',
  'disabled',
]);

export const ModelPreFlightStatusSchema = z.enum(['completed', 'incomplete', 'failed']);

export const ModelLiveTestStatusSchema = z.enum(['passed', 'warning', 'failed']);

export const ModelArmorModeSchema = z.enum(['enforce_mask', 'observe_only', 'disabled']);

export const ModelArmorToolResultPiActionSchema = z.enum(['leave_out', 'stop_call']);

/** Minimum Antigravity CLI version required for full `admin_settings.json` runtime governance enforcement. */
export const MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY = '1.5.30';

/** HTTP header read by the Gateway and usage endpoints to attribute a request to a primary or secondary team. */
export const PROJECT_TEAM_ID_HEADER = 'X-AGY-Team-Id';

export const PROJECT_TEAM_ID_REGEX = /^[A-Za-z0-9._:-]{1,64}$/;

export const LAPTOP_SAFETY_PERMISSION_PRESETS = ['request_review', 'default', 'turbo'] as const;

export const LAPTOP_SAFETY_REMOTE_PERMISSION_PRESETS = [
  'request_review',
  'default',
  'auto',
  'turbo',
] as const;

export const LAPTOP_SAFETY_JS_EXECUTION_POLICIES = [
  'disabled',
  'request_review',
  'not_enforced',
] as const;

/**
 * Safe default workstation policy. Uses `permissionPreset: 'default'` (not `'request_review'`)
 * so Turbo is blocked while sandboxed command execution still works in Enterprise Gateway sessions.
 */
export const DEFAULT_LAPTOP_SAFETY_POLICY: LaptopSafetyPolicy = {
  agentControls: {
    permissionPreset: 'default',
  },
  browserControls: {
    browserEnabled: true,
    javascriptExecutionPolicy: 'not_enforced',
    actuationAllowedUrls: [],
  },
  mcpControls: {
    mcpEnabled: true,
    mcpAllowlist: null,
  },
  pluginControls: {
    pluginsDisabled: false,
    marketplaceDisabled: false,
  },
};

function cloneLaptopSafetyMcpAllowlist(
  raw: LaptopSafetyMcpAllowlist | null | undefined,
): LaptopSafetyMcpAllowlist | null {
  if (!raw?.mcpServers) return null;
  const local = (raw.mcpServers.local_servers ?? []).map((entry): LaptopSafetyMcpLocalServer => ({
    id: entry.id,
    ...(entry.command !== undefined ? { command: entry.command } : {}),
    ...(entry.args !== undefined ? { args: [...entry.args] } : {}),
  }));
  const remote = (raw.mcpServers.remote_servers ?? []).map(
    (entry): LaptopSafetyMcpRemoteServer => ({
      id: entry.id,
      ...(entry.url !== undefined ? { url: entry.url } : {}),
    }),
  );
  if (local.length === 0 && remote.length === 0) return null;
  return {
    mcpServers: {
      ...(local.length > 0 ? { local_servers: local } : {}),
      ...(remote.length > 0 ? { remote_servers: remote } : {}),
    },
  };
}

/** Returns a fresh deep clone of `policy`, falling back to `DEFAULT_LAPTOP_SAFETY_POLICY`. */
export function cloneLaptopSafetyPolicy(
  policy?: LaptopSafetyPolicy | null,
): LaptopSafetyPolicy & {
  mcpControls: { mcpEnabled: boolean; mcpAllowlist: LaptopSafetyMcpAllowlist | null };
} {
  const src = policy ?? DEFAULT_LAPTOP_SAFETY_POLICY;
  const mcpAllowlist = cloneLaptopSafetyMcpAllowlist(src.mcpControls?.mcpAllowlist);
  return {
    agentControls: {
      permissionPreset: src.agentControls?.permissionPreset ?? 'default',
      ...(src.agentControls?.remotePermissionPreset !== undefined
        ? { remotePermissionPreset: src.agentControls.remotePermissionPreset }
        : {}),
    },
    browserControls: {
      browserEnabled: src.browserControls?.browserEnabled ?? true,
      javascriptExecutionPolicy: src.browserControls?.javascriptExecutionPolicy ?? 'not_enforced',
      actuationAllowedUrls: [...(src.browserControls?.actuationAllowedUrls ?? [])],
    },
    mcpControls: {
      mcpEnabled: src.mcpControls?.mcpEnabled ?? true,
      mcpAllowlist,
    },
    pluginControls: {
      pluginsDisabled: src.pluginControls?.pluginsDisabled ?? false,
      marketplaceDisabled: src.pluginControls?.marketplaceDisabled ?? false,
    },
  };
}

const ACTUATION_URL_HOST_RE =
  /^(?:(?:\*\.)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/;

/**
 * Validates an `http://` or `https://` URL pattern for `browserControls.actuationAllowedUrls`
 * (for example `https://*.example.com/*` or `http://localhost:3000/*`).
 */
export function isValidActuationAllowedUrlPattern(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return false;
  if (/[\x00-\x20\x7f\\@#]/.test(trimmed)) return false;
  const match = /^https?:\/\/([^/?]+)(?:[/?].*)?$/i.exec(trimmed);
  if (!match) return false;
  const hostPort = match[1];
  const hostMatch = ACTUATION_URL_HOST_RE.exec(hostPort);
  if (!hostMatch) return false;
  if (hostMatch[1] !== undefined) {
    const port = Number(hostMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function isValidHttpUrlWithoutCredentials(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return false;
  if (/[\x00-\x20\x7f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return true;
  } catch {
    return false;
  }
}

function hasUniqueServerIds(items: ReadonlyArray<{ id: string }>): boolean {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

/**
 * Renders the safety-only Antigravity `admin_settings.json` object from a stored policy.
 * Omits `mcpAllowlist` when MCP is disabled or empty so Antigravity never receives `null`
 * where an object is expected, and sets `marketplaceDisabled: true` whenever `pluginsDisabled` is true.
 */
export function buildAntigravityAdminSafetySettings(
  policy?: LaptopSafetyPolicy | null,
): AntigravityAdminSafetySettings {
  const cloned = cloneLaptopSafetyPolicy(policy);
  const pluginsDisabled = cloned.pluginControls.pluginsDisabled;
  const mcpAllowlist = cloned.mcpControls.mcpEnabled ? cloned.mcpControls.mcpAllowlist : null;
  return {
    agentControls: {
      permissionPreset: cloned.agentControls.permissionPreset,
      ...(cloned.agentControls.remotePermissionPreset !== undefined
        ? { remotePermissionPreset: cloned.agentControls.remotePermissionPreset }
        : {}),
    },
    browserControls: {
      browserEnabled: cloned.browserControls.browserEnabled,
      javascriptExecutionPolicy: cloned.browserControls.javascriptExecutionPolicy,
      actuationAllowedUrls: [...cloned.browserControls.actuationAllowedUrls],
    },
    mcpControls: {
      mcpEnabled: cloned.mcpControls.mcpEnabled,
      ...(mcpAllowlist ? { mcpAllowlist } : {}),
    },
    pluginControls: {
      pluginsDisabled,
      marketplaceDisabled: pluginsDisabled ? true : cloned.pluginControls.marketplaceDisabled,
    },
  };
}

export const ProjectTeamIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    PROJECT_TEAM_ID_REGEX,
    'Team ID must be 1 to 64 characters using letters, digits, ".", "_", ":", or "-"',
  );

export const PersonalUsageTeamOptionSchema = z.object({
  teamId: z.string().trim().min(1).max(64),
  teamName: z.string().trim().min(1).max(160),
  buId: z.string().trim().min(1).max(64).optional(),
  buName: z.string().trim().min(1).max(160).optional(),
  isPrimary: z.boolean(),
  monthlyLimitUsd: z.number().min(0).nullable().optional(),
  monthlySpentUsd: z.number().min(0).nullable().optional(),
  monthlyUncapped: z.boolean().optional(),
  utilizationPct: z.number().min(0).nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  redacted: z.boolean().optional(),
});

export const LaptopSafetyPermissionPresetSchema = z.enum(LAPTOP_SAFETY_PERMISSION_PRESETS);

export const LaptopSafetyRemotePermissionPresetSchema = z.enum(
  LAPTOP_SAFETY_REMOTE_PERMISSION_PRESETS,
);

export const LaptopSafetyJsExecutionPolicySchema = z.enum(LAPTOP_SAFETY_JS_EXECUTION_POLICIES);

export const LaptopSafetyActuationUrlPatternSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(
    isValidActuationAllowedUrlPattern,
    'Must be a valid http(s) URL pattern without spaces, credentials, or fragments (for example https://*.example.com/*)',
  );

const LaptopSafetyServerIdSchema = z
  .string()
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'Server ID must not contain control characters')
  .trim()
  .min(1)
  .max(128);

export const LaptopSafetyMcpLocalServerSchema = z
  .object({
    id: LaptopSafetyServerIdSchema,
    command: z
      .string()
      .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'Command must not contain control characters')
      .trim()
      .min(1)
      .max(256)
      .optional(),
    args: z
      .array(
        z
          .string()
          .max(512)
          .refine((v) => !/[\r\n\0]/.test(v), 'Command arguments must not contain line breaks or null bytes'),
      )
      .max(64)
      .optional(),
  })
  .strict()
  .transform((entry): LaptopSafetyMcpLocalServer => ({
    id: entry.id,
    ...(entry.command !== undefined ? { command: entry.command } : {}),
    ...(entry.args !== undefined ? { args: [...entry.args] } : {}),
  }));

export const LaptopSafetyMcpRemoteServerSchema = z
  .object({
    id: LaptopSafetyServerIdSchema,
    url: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        isValidHttpUrlWithoutCredentials,
        'Remote MCP server URL must be a valid http(s) URL without embedded credentials',
      )
      .optional(),
  })
  .strict()
  .transform((entry): LaptopSafetyMcpRemoteServer => ({
    id: entry.id,
    ...(entry.url !== undefined ? { url: entry.url } : {}),
  }));

export const LaptopSafetyMcpAllowlistSchema = z
  .object({
    mcpServers: z
      .object({
        local_servers: z
          .array(LaptopSafetyMcpLocalServerSchema)
          .max(200)
          .refine(hasUniqueServerIds, 'Duplicate local MCP server ID')
          .optional(),
        remote_servers: z
          .array(LaptopSafetyMcpRemoteServerSchema)
          .max(200)
          .refine(hasUniqueServerIds, 'Duplicate remote MCP server ID')
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .transform((val): LaptopSafetyMcpAllowlist | null => cloneLaptopSafetyMcpAllowlist(val));

export const LaptopSafetyAgentControlsSchema = z
  .object({
    permissionPreset: LaptopSafetyPermissionPresetSchema.default('default'),
    remotePermissionPreset: LaptopSafetyRemotePermissionPresetSchema.optional(),
  })
  .strict();

export const LaptopSafetyBrowserControlsSchema = z
  .object({
    browserEnabled: z.boolean().default(true),
    javascriptExecutionPolicy: LaptopSafetyJsExecutionPolicySchema.default('not_enforced'),
    actuationAllowedUrls: z
      .array(LaptopSafetyActuationUrlPatternSchema)
      .max(200)
      .transform((arr) => Array.from(new Set(arr)))
      .default(() => []),
  })
  .strict();

export const LaptopSafetyMcpControlsSchema = z
  .object({
    mcpEnabled: z.boolean().default(true),
    mcpAllowlist: LaptopSafetyMcpAllowlistSchema.nullable()
      .optional()
      .transform((val) => val ?? null),
  })
  .strict();

export const LaptopSafetyPluginControlsSchema = z
  .object({
    pluginsDisabled: z.boolean().default(false),
    marketplaceDisabled: z.boolean().default(false),
  })
  .strict();

export const LaptopSafetyPolicySchema = z
  .object({
    agentControls: LaptopSafetyAgentControlsSchema.default(() => ({
      permissionPreset: 'default' as const,
    })),
    browserControls: LaptopSafetyBrowserControlsSchema.default(() => ({
      browserEnabled: true,
      javascriptExecutionPolicy: 'not_enforced' as const,
      actuationAllowedUrls: [],
    })),
    mcpControls: LaptopSafetyMcpControlsSchema.default(() => ({
      mcpEnabled: true,
      mcpAllowlist: null,
    })),
    pluginControls: LaptopSafetyPluginControlsSchema.default(() => ({
      pluginsDisabled: false,
      marketplaceDisabled: false,
    })),
  })
  .strict();

export const ModelArmorVerdictSchema = z.enum(['PASS', 'MASKED', 'BLOCKED']);

export const ModelArmorInspectionStatusSchema = z.enum([
  'live',
  'unconfigured',
  'local_dev',
  'needs_access',
]);

export const ModelArmorSdpModeSchema = z.enum(['inline_mask', 'inspect_only', 'disabled']);

export const ModelArmorSdpInfoTypesSourceSchema = z.enum(['dlp_api', 'observed', 'none']);

export const ModelArmorRaiFilterSchema = z.object({
  category: z.string().min(1),
  threshold: z.string().min(1),
  enabled: z.boolean(),
});

export const ModelArmorFilterStateSchema = z.object({
  piAndJailbreak: z.object({
    enabled: z.boolean(),
    confidenceLevel: z.string().nullable(),
  }),
  sdp: z.object({
    mode: ModelArmorSdpModeSchema,
    inspectTemplate: z.string().nullable(),
    deidentifyTemplate: z.string().nullable(),
    infoTypes: z.array(z.string()),
    infoTypesSource: ModelArmorSdpInfoTypesSourceSchema,
  }),
  raiFilters: z.array(ModelArmorRaiFilterSchema),
  maliciousUris: z.object({
    enabled: z.boolean(),
    regionSupported: z.boolean(),
  }),
  csam: z.object({
    enabled: z.boolean(),
  }),
});

export const ModelArmorTemplateOptionSchema = z.object({
  templateId: z.string().min(1),
  location: z.string().min(1),
  resourceName: z.string().min(1).optional(),
  displayName: z.string().optional(),
  updatedAt: z.string().nullable().optional(),
});

export const ModelArmorTemplateInspectionResponseSchema = ModelArmorFilterStateSchema.extend({
  modelArmorMode: ModelArmorModeSchema.optional(),
  status: ModelArmorInspectionStatusSchema,
  templateId: z.string().nullable(),
  location: z.string().nullable(),
  latencyMs: z.number().int().min(0).nullable(),
  checkedAt: z.string(),
  availableTemplates: z.array(ModelArmorTemplateOptionSchema).optional(),
  note: z.string().optional(),
});

export const DeepDiveGovernanceRequestEnvelopeSchema = z.object({
  p50InputTokens: z.number().min(0),
  p95InputTokens: z.number().min(0),
  maxInputTokens: z.number().min(0),
  p95RequestUsd: z.number().min(0),
  maxRequestUsd: z.number().min(0),
  p95SchemaEstTokens: z.number().min(0),
  peakRpm: z.number().min(0),
  peakTpm: z.number().min(0),
});

export const TopUpStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

export const DeploymentProfileSchema = z.enum(['enterprise', 'government_citizen']);

export const PrimaryDistributionChannelSchema = z.enum([
  'ide_extension',
  'desktop_installer',
  'browser_workspace',
  'pipe_to_shell',
]);

export const DEFAULT_EXTENSION_PUBLISHER_ID = 'antigravity-gateway.agy-connect';

export const EXTENSION_PUBLISHER_ID_REGEX = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;

export const ExtensionPublisherIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(128)
  .regex(
    EXTENSION_PUBLISHER_ID_REGEX,
    'Extension publisher ID must match "<publisher>.<extension>" (letters, digits, hyphens)',
  );

export const AuthPhaseSchema = z.enum([
  'phase1_portal',
  'phase2_broker',
  'mtls_cert',
  'citizen_dpop',
  'eval_runner',
]);

export const PortalAuthSourceSchema = z.enum(['iap', 'oidc', 'session', 'none']);

export const ReconciliationStatusSchema = z.enum([
  'RECONCILED',
  'PENDING_BILLING_EXPORT',
  'MISSING_BILLING_DATA',
  'RATE_DRIFT_REVIEW',
  'NOT_CONFIGURED',
  'QUERY_FAILED',
]);

export const TraceSpanStatusSchema = z.enum(['ok', 'warning', 'error']);

export const AlertActionTakenSchema = z.enum(['NOTIFY', 'DOWNGRADE', 'BLOCK']);

export const ExecutionModeSchema = z.enum(['live_gateway', 'local_dev']);

export const TelemetrySourceIdSchema = z.enum([
  'all',
  'custom_logs',
  'litellm',
  'antigravity_direct',
]);

export const ConcreteTelemetrySourceIdSchema = z.enum([
  'custom_logs',
  'litellm',
  'antigravity_direct',
]);

export const DirectAuthMethodSchema = z.enum(['gateway_key', 'cloud_identity', 'wif']);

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

const OptionalNullableIsoDatetimeSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .datetime({ offset: true, message: 'Must be a valid ISO-8601 datetime with timezone offset' }),
  ])
  .transform((val) => (val === '' ? null : val));

const IsoDateOrDatetimeSchema = z
  .string()
  .trim()
  .refine(
    (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isNaN(Date.parse(v)),
    'Must be a valid YYYY-MM-DD date or ISO-8601 datetime',
  );

const OptionalNullableIsoDateOrDatetimeSchema = z
  .union([z.literal(''), z.null(), IsoDateOrDatetimeSchema])
  .transform((val) => (val === '' ? null : val));

const OptionalQueryDateYmdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const OptionalNullableSamlEntityIdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((v) => !/[\r\n\0]/.test(v), 'SAML Entity ID must not contain control characters'),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableSamlCertSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(16).max(16_384)])
  .transform((val) => (val === '' ? null : val));

const OptionalQueryIsoDatetimeSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .datetime({ offset: true, message: 'Must be a valid ISO-8601 datetime with timezone offset' }),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const BQ_TABLE_FQN_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;

/**
 * Strictly validates a BigQuery fully-qualified table identifier (`project.dataset.table`)
 * so table references interpolated into SQL cannot carry injection payloads.
 */
export function isValidBigQueryTableFqn(raw: string): boolean {
  return BQ_TABLE_FQN_REGEX.test(raw.trim());
}

const OptionalNullableBigQueryTableSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .refine(
        isValidBigQueryTableFqn,
        'BigQuery table must match project.dataset.table (letters, digits, _, -)',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const CanonicalModelIdSchema = SlugIdSchema.transform((val) => val.toLowerCase());

export const DowngradeTargetModelIdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z.literal(NO_DOWNGRADE_SENTINEL),
    CanonicalModelIdSchema,
  ])
  .transform((val) => (val === '' ? null : val));

const FallbackModelIdsSchema = z
  .array(CanonicalModelIdSchema)
  .max(16)
  .transform((arr) => Array.from(new Set(arr)));

/** Safe ASCII HTTP header name regex (RFC 7230 subset without whitespace/special punctuation). */
export const SAFE_HTTP_HEADER_NAME_REGEX = /^[A-Za-z0-9-]+$/;

/** Hop-by-hop, framing, and routing-spoof headers forbidden in custom model headers. */
export const FORBIDDEN_EXTRA_HEADER_NAMES: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

export function isForbiddenCustomHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_EXTRA_HEADER_NAMES.has(lower)) return true;
  if (lower.startsWith('x-agy-')) return true;
  return false;
}

type Ipv4Octets = [number, number, number, number];

function parseIpv4ToOctets(raw: string): Ipv4Octets | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function ipv4ToUint32([a, b, c, d]: Ipv4Octets): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function parseIpv6ToHextets(raw: string): number[] | null {
  let addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) {
    addr = addr.slice(0, zoneIdx);
  }
  if (!addr || !addr.includes(':')) return null;

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (part: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingIpv4 && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4ToOctets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSegmentList(doubleColonParts[0], true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSegmentList(doubleColonParts[0], false);
  const right = parseSegmentList(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function ipv6HextetsToBigInt(hextets: number[]): bigint {
  let acc = 0n;
  for (const h of hextets) {
    acc = (acc << 16n) | BigInt(h & 0xffff);
  }
  return acc;
}

/**
 * Extracts an embedded IPv4 address from IPv4-mapped (`::ffff:0:0/96`),
 * IPv4-translated (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`), or deprecated
 * IPv4-compatible (`::/96`, excluding `::` and `::1`) IPv6 literals.
 */
function unwrapIpv4FromIpv6(hextets: number[]): Ipv4Octets | null {
  const isIpv4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  const isIpv4Translated =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0xffff &&
    hextets[5] === 0;
  const isNat64 =
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  const isDeprecatedIpv4Compatible =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    (hextets[6] !== 0 || hextets[7] > 1);

  if (isIpv4Mapped || isIpv4Translated || isNat64 || isDeprecatedIpv4Compatible) {
    return [
      (hextets[6] >> 8) & 0xff,
      hextets[6] & 0xff,
      (hextets[7] >> 8) & 0xff,
      hextets[7] & 0xff,
    ];
  }
  return null;
}

function isAlwaysBlockedIpv4([a, b]: Ipv4Octets): boolean {
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    a === 127 || // 127.0.0.0/8 loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local & cloud metadata
    a >= 224 // multicast & reserved
  );
}

function isPrivateVpcIpv4([a, b]: Ipv4Octets): boolean {
  return (
    a === 10 || // 10.0.0.0/8 RFC1918
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 RFC1918
    (a === 192 && b === 168) || // 192.168.0.0/16 RFC1918
    (a === 100 && b >= 64 && b <= 127) // 100.64.0.0/10 CGNAT / internal cloud
  );
}

function isAlwaysBlockedIpv6(hextets: number[]): boolean {
  const isAllZero = hextets.every((h) => h === 0);
  if (isAllZero) return true; // :: unspecified

  const isLoopback =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1;
  if (isLoopback) return true; // ::1

  // fe80::/10 link-local (fe80:: through febf::)
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;

  // ff00::/8 multicast
  if ((hextets[0] & 0xff00) === 0xff00) return true;

  // AWS IMDSv2 IPv6 metadata endpoint: fd00:ec2::254
  const isAwsImdsV6 =
    hextets[0] === 0xfd00 &&
    hextets[1] === 0x0ec2 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 0x0254;
  if (isAwsImdsV6) return true;

  const unwrapped = unwrapIpv4FromIpv6(hextets);
  if (unwrapped && isAlwaysBlockedIpv4(unwrapped)) return true;

  return false;
}

function isPrivateVpcIpv6(hextets: number[]): boolean {
  // fc00::/7 unique local addresses (AWS IMDS fd00:ec2::254 already blocked above)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  const unwrapped = unwrapIpv4FromIpv6(hextets);
  if (unwrapped && isPrivateVpcIpv4(unwrapped)) return true;
  return false;
}

function isAlwaysBlockedHostname(host: string): boolean {
  if (!host || host.startsWith('.') || host.includes('..')) return true;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.goog') ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal'
  );
}

function isPrivateHostname(host: string): boolean {
  if (!host.includes('.')) return true;
  return (
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.svc') ||
    host.endsWith('.cluster.local') ||
    host.endsWith('.p.googleapis.com') ||
    host.endsWith('.corp') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa')
  );
}

function normalizeHostPattern(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isAllowedPrivateHostPatternSyntax(raw: string): boolean {
  const norm = normalizeHostPattern(raw);
  if (!norm || norm.length > 253) return false;
  if (/[\s\r\n\0]/.test(raw) || norm.includes('://') || containsEnvInterpolation(raw)) return false;

  // Reject wildcard-all or always-blocked hostnames outright
  if (norm === '*' || norm === '*.*' || isAlwaysBlockedHostname(norm.replace(/^\*\./, ''))) {
    return false;
  }

  // IPv4 CIDR or exact IPv4
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(norm)) {
    const [ipPart, prefixStr] = norm.split('/');
    const octets = parseIpv4ToOctets(ipPart);
    if (!octets) return false;
    if (prefixStr !== undefined) {
      const prefix = Number(prefixStr);
      if (!Number.isInteger(prefix) || prefix < 8 || prefix > 32) return false;
    }
    if (isAlwaysBlockedIpv4(octets)) return false;
    return true;
  }

  // IPv6 CIDR or exact IPv6
  if (norm.includes(':')) {
    const [ipPart, prefixStr] = norm.split('/');
    const hextets = parseIpv6ToHextets(ipPart);
    if (!hextets) return false;
    if (prefixStr !== undefined) {
      const prefix = Number(prefixStr);
      if (!Number.isInteger(prefix) || prefix < 16 || prefix > 128) return false;
    }
    if (isAlwaysBlockedIpv6(hextets)) return false;
    return true;
  }

  // Hostname or leading wildcard (*.domain)
  return /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
    norm,
  );
}

function hostMatchesPrivateAllowlistEntry(
  host: string,
  hostIpv4: Ipv4Octets | null,
  hostIpv6: number[] | null,
  rawPattern: string,
): boolean {
  const pattern = normalizeHostPattern(rawPattern);
  if (!pattern) return false;

  // IPv4 or IPv4 CIDR pattern
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(pattern)) {
    if (!hostIpv4) return false;
    const [netPart, prefixStr] = pattern.split('/');
    const netOctets = parseIpv4ToOctets(netPart);
    if (!netOctets) return false;
    const prefix = prefixStr !== undefined ? Number(prefixStr) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0);
    return (ipv4ToUint32(hostIpv4) & mask) === (ipv4ToUint32(netOctets) & mask);
  }

  // IPv6 or IPv6 CIDR pattern
  if (pattern.includes(':')) {
    if (!hostIpv6) return false;
    const [netPart, prefixStr] = pattern.split('/');
    const netHextets = parseIpv6ToHextets(netPart);
    if (!netHextets) return false;
    const prefix = prefixStr !== undefined ? Number(prefixStr) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
    const allOnes = (1n << 128n) - 1n;
    const mask = prefix === 0 ? 0n : (allOnes << BigInt(128 - prefix)) & allOnes;
    return (ipv6HextetsToBigInt(hostIpv6) & mask) === (ipv6HextetsToBigInt(netHextets) & mask);
  }

  // Wildcard host pattern (*.internal, *.prod.internal)
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // includes leading dot, e.g. ".prod.internal"
    return host.length > suffix.length && host.endsWith(suffix);
  }

  return host === pattern;
}

/**
 * Validates that an OIDC issuer or JWKS URL uses `https://` and does not target
 * cloud metadata servers, loopback addresses, or RFC1918 / link-local / internal hosts (SSRF guard).
 * Normalizes trailing DNS dots and unwraps IPv4-mapped / NAT64 / translated IPv6 literals.
 */
function isNonPublicSpecialIpv6(hextets: number[]): boolean {
  // ::/96 IPv4-compatible (covers :: and ::1 as well)
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    return true;
  }
  // 64:ff9b::/96 well-known NAT64
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0
  ) {
    return true;
  }
  // 64:ff9b:1::/48 local-use NAT64
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0x0001) return true;
  // 100::/64 discard-only
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) return true;
  // 2001::/32 Teredo
  if (hextets[0] === 0x2001 && hextets[1] === 0x0000) return true;
  // 2001:2::/48 benchmarking
  if (hextets[0] === 0x2001 && hextets[1] === 0x0002 && hextets[2] === 0x0000) return true;
  // 2001:20::/28 ORCHIDv2
  if (hextets[0] === 0x2001 && (hextets[1] & 0xfff0) === 0x0020) return true;
  // 2001:db8::/32 documentation
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) return true;
  // 2002::/16 6to4
  if (hextets[0] === 0x2002) return true;
  // fec0::/10 deprecated site-local
  if ((hextets[0] & 0xffc0) === 0xfec0) return true;
  return false;
}

export function isSafeHttpsIssuerUrl(raw: string): boolean {
  if (!raw || /[\r\n\0]/.test(raw)) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isAlwaysBlockedHostname(host)) return false;

  // IPv6 literals: parse full hextets and block loopback, unspecified, link-local (fe80::/10),
  // unique-local (fc00::/7), multicast, AWS IMDSv2 (fd00:ec2::254), and any IPv4-mapped/translated forms.
  if (host.includes(':')) {
    const hextets = parseIpv6ToHextets(host);
    if (!hextets) return false;
    if (isAlwaysBlockedIpv6(hextets) || isPrivateVpcIpv6(hextets) || isNonPublicSpecialIpv6(hextets)) {
      return false;
    }
    if (unwrapIpv4FromIpv6(hextets) !== null) return false;
    return true;
  }

  const ipv4 = parseIpv4ToOctets(host);
  if (ipv4) {
    if (isAlwaysBlockedIpv4(ipv4) || isPrivateVpcIpv4(ipv4)) return false;
    return true;
  }

  // Reject single-label and internal/local hostnames
  if (isPrivateHostname(host)) {
    return false;
  }

  return true;
}

export type ValidateModelApiBaseResult =
  | { ok: true; normalized: string; isPrivate: boolean }
  | { ok: false; error: string };

/**
 * Policy-aware SSRF validation for model API base URLs.
 * Unconditionally blocks cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`,
 * `metadata.google.internal`, `metadata.goog`), loopback (`127.0.0.0/8`, `::1`, `localhost`),
 * unspecified (`0.0.0.0`, `::`), trailing-dot bypasses, IPv4-mapped IPv6 bypasses,
 * credentials-in-URL, env interpolation, and plaintext `http://` to public hosts.
 * Private VPC targets (RFC1918, CGNAT, ULA, `.internal`/`.local`/`*.p.googleapis.com`, and private `http://`)
 * are permitted ONLY when `opts.allowPrivateVpc === true` (and matching `opts.allowedPrivateHosts` if non-empty).
 */
export function validateModelApiBaseUrl(
  raw: string,
  opts: { allowPrivateVpc?: boolean; allowedPrivateHosts?: readonly string[] } = {},
): ValidateModelApiBaseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'API base URL must not be empty.' };
  }
  if (containsEnvInterpolation(trimmed)) {
    return { ok: false, error: NO_ENV_INTERPOLATION_MESSAGE };
  }
  if (/[\r\n\0]/.test(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, error: 'API base URL must not contain whitespace or control characters.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'API base URL must be a valid http(s) URL.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      error: 'API base URL must use https:// (or http:// only for approved private VPC endpoints).',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'API base URL must not embed credentials in userinfo.' };
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const host = rawHost.replace(/\.+$/, '');
  if (isAlwaysBlockedHostname(host)) {
    return {
      ok: false,
      error: 'API base URL cannot target loopback or cloud metadata hosts.',
    };
  }

  let isPrivateHost = false;
  let hostIpv4: Ipv4Octets | null = null;
  let hostIpv6: number[] | null = null;

  if (host.includes(':')) {
    hostIpv6 = parseIpv6ToHextets(host);
    if (!hostIpv6) {
      return { ok: false, error: 'API base URL contains an invalid IPv6 host.' };
    }
    if (isAlwaysBlockedIpv6(hostIpv6)) {
      return {
        ok: false,
        error: 'API base URL cannot target loopback, link-local, or cloud metadata addresses.',
      };
    }
    hostIpv4 = unwrapIpv4FromIpv6(hostIpv6);
    isPrivateHost = isPrivateVpcIpv6(hostIpv6);
  } else {
    hostIpv4 = parseIpv4ToOctets(host);
    if (hostIpv4) {
      if (isAlwaysBlockedIpv4(hostIpv4)) {
        return {
          ok: false,
          error: 'API base URL cannot target loopback, unspecified, reserved, or cloud metadata IP addresses.',
        };
      }
      isPrivateHost = isPrivateVpcIpv4(hostIpv4);
    } else {
      isPrivateHost = isPrivateHostname(host);
    }
  }

  if (parsed.protocol === 'http:' && !isPrivateHost) {
    return {
      ok: false,
      error: 'Public API base URLs must use https:// (http:// is only permitted for approved private VPC endpoints).',
    };
  }

  if (isPrivateHost) {
    if (!opts.allowPrivateVpc) {
      return {
        ok: false,
        error: 'Private VPC and internal API base URLs are disabled by organization policy (allowPrivateVpcEndpoints=false).',
      };
    }
    const allowlist = (opts.allowedPrivateHosts ?? []).map((h) => h.trim()).filter(Boolean);
    if (allowlist.length > 0) {
      const matched = allowlist.some((pattern) =>
        hostMatchesPrivateAllowlistEntry(host, hostIpv4, hostIpv6, pattern),
      );
      if (!matched) {
        return {
          ok: false,
          error: `Private endpoint host '${host}' is not permitted by allowedPrivateEndpointHosts.`,
        };
      }
    }
  }

  if (rawHost !== host && !host.includes(':')) {
    parsed.hostname = host;
  }
  const normalized =
    parsed.pathname === '/' && !parsed.search && !parsed.hash
      ? parsed.origin
      : parsed.toString().replace(/\/+$/, '');

  return { ok: true, normalized, isPrivate: isPrivateHost };
}

const OptionalNullableSafeHttpsUrlSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .url('Must be a valid https:// URL')
      .refine(
        isSafeHttpsIssuerUrl,
        'URL must be an https:// URL targeting a non-private, non-metadata host',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

/** Matches valid GCP Project IDs (standard lowercase slug or legacy `domain:project`). */
export const GCP_PROJECT_ID_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?:)?[a-z][a-z0-9-]{4,29}$/;

/** Strictly validates Vertex AI Model Garden publisher slugs (e.g. `google`, `anthropic`, `deepseek-ai`, `zai-org`). */
export const SAFE_PUBLISHER_SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** Strictly validates Vertex AI Model Garden model slugs (e.g. `gemini-4-neon`, `claude-fable-5-2`, `glm-5.2-maas`). */
export const SAFE_MODEL_GARDEN_SLUG_REGEX = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/** Strictly validates Vertex AI locations (`global` or lowercase GCP region identifiers like `us-central1`). */
export const SAFE_VERTEX_LOCATION_REGEX = /^[a-z][a-z0-9-]{1,63}$/;

/** Strictly validates GCP Partner Service Usage names (`*.cloudpartnerservices.goog`) to prevent arbitrary API enablement / SSRF. */
export const SAFE_PARTNER_SERVICE_NAME_REGEX =
  /^[a-z0-9][a-z0-9.-]{1,120}\.cloudpartnerservices\.goog$/i;

/** Strictly validates GCP Secret Manager resource references (`projects/<project>/secrets/<secret>[/versions/<num|latest>]`). */
export const SAFE_SECRET_MANAGER_REF_REGEX =
  /^projects\/[a-z0-9-]{4,64}\/secrets\/[A-Za-z0-9_-]{3,128}(\/versions\/([0-9]+|latest))?$/;

/** Strictly validates Model Armor short template IDs without path traversal or URL metacharacters. */
export const SAFE_MODEL_ARMOR_SHORT_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Strictly validates full Model Armor template resource names (`projects/<project>/locations/<location>/templates/<id>`). */
export const SAFE_MODEL_ARMOR_RESOURCE_REGEX =
  /^projects\/([a-z][a-z0-9-]{3,63})\/locations\/([a-z][a-z0-9-]{1,63})\/templates\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

export function isValidModelArmorTemplateId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('..')) return false;
  return (
    SAFE_MODEL_ARMOR_SHORT_ID_REGEX.test(trimmed) ||
    SAFE_MODEL_ARMOR_RESOURCE_REGEX.test(trimmed)
  );
}

/**
 * Blocks LiteLLM / shell environment variable interpolation syntax (`os.environ/...` and `${...}`)
 * in user-supplied model routing and credential fields (mitigates CVE-2026-59819).
 */
export function containsEnvInterpolation(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return false;
  return /os\.environ\s*[\/[.]/i.test(trimmed) || /\$\{[^}]*\}/.test(trimmed);
}

const NO_ENV_INTERPOLATION_MESSAGE =
  'Must not contain environment variable interpolation (os.environ/ or ${...})';

const SafeWriteOnlyApiKeySchema = z
  .string()
  .trim()
  .min(4, 'API key must be at least 4 characters')
  .max(4096)
  .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
  .refine((v) => !/[\r\n\0]/.test(v), 'API key must not contain newline or control characters');

const OptionalNullableWriteOnlyApiKeySchema = z
  .union([z.literal(''), z.null(), SafeWriteOnlyApiKeySchema])
  .transform((val) => (val === '' ? null : val));

const OptionalInlineApiKeySchema = z
  .union([z.literal(''), z.null(), SafeWriteOnlyApiKeySchema])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const OptionalNullableSecretManagerRefSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(256)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => SAFE_SECRET_MANAGER_REF_REGEX.test(v),
        'Secret Manager reference must match projects/<project>/secrets/<secret>[/versions/<version|latest>]',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const SAFE_ENV_VAR_REF_REGEX = /^(?:env:)?[A-Z][A-Z0-9_]{1,127}$/;

const OptionalNullableClientSecretRefSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(256)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => SAFE_SECRET_MANAGER_REF_REGEX.test(v) || SAFE_ENV_VAR_REF_REGEX.test(v),
        'Client secret ref must be a GCP Secret Manager resource path (projects/<project>/secrets/<name>[/versions/<ver>]) or an uppercase env var name',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const GovernanceIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((v) => !/[\r\n\0]/.test(v), 'Must not contain control characters');

const OptionalNullableGovernanceIdentifierListSchema = z
  .array(GovernanceIdentifierSchema)
  .max(200)
  .transform((arr) => Array.from(new Set(arr)))
  .nullable()
  .optional();

const CidrEntrySchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[0-9a-fA-F:.]+(?:\/[0-9]{1,3})?$/, 'Must be a valid IP or CIDR block');

/** Safe OIDC WIF `aud` URI or identifier (max 256 chars, zero whitespace/control/env-interpolation/unsafe schemes). */
export const WifAudienceSchema = z
  .string()
  .trim()
  .min(1, 'WIF audience must not be empty')
  .max(256, 'WIF audience must be 256 characters or fewer')
  .refine((v) => !/[\s\r\n\0]/.test(v), 'WIF audience must not contain whitespace or control characters')
  .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
  .refine(
    (v) => !/^(?:javascript|data|file|vbscript):/i.test(v),
    'WIF audience must not use an unsafe URI scheme',
  )
  .refine((v) => {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) {
      try {
        const u = new URL(v);
        return u.username === '' && u.password === '';
      } catch {
        return false;
      }
    }
    return /^[A-Za-z0-9._:/@+-]+$/.test(v);
  }, 'WIF audience must be a safe URI or audience identifier');

const OptionalNullableWifAudienceSchema = z
  .union([z.literal(''), z.null(), WifAudienceSchema])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableSafeApiBaseSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(512)
      .superRefine((v, ctx) => {
        const res = validateModelApiBaseUrl(v, { allowPrivateVpc: true });
        if (!res.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: res.error,
          });
        }
      }),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableAwsRegionSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(64)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => /^[a-z]{2,8}(?:-[a-z]+)+-[0-9]+$/.test(v),
        'AWS region must be a valid lowercase AWS region identifier (e.g. us-east-1, ap-southeast-1)',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableExtraHeadersSchema = z
  .union([
    z.null(),
    z.record(z.string(), z.string()).superRefine((headers, ctx) => {
      const entries = Object.entries(headers);
      if (entries.length > 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'At most 32 custom HTTP headers are allowed',
        });
      }
      for (const [key, value] of entries) {
        if (!key || key.length > 128 || !SAFE_HTTP_HEADER_NAME_REGEX.test(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `Invalid HTTP header name '${key}': must match /^[A-Za-z0-9-]+$/`,
          });
        } else if (isForbiddenCustomHeaderName(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `Header '${key}' is forbidden (cannot override host, framing, or X-AGY-* headers)`,
          });
        }
        if (value.length > 2048) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `Header '${key}' value exceeds 2048 characters`,
          });
        } else if (/[\r\n\0]/.test(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `Header '${key}' value must not contain CR, LF, or NUL characters`,
          });
        } else if (containsEnvInterpolation(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: NO_ENV_INTERPOLATION_MESSAGE,
          });
        }
      }
    }),
  ]);

const OptionalNullableAuthHeaderNameSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => SAFE_HTTP_HEADER_NAME_REGEX.test(v),
        'Auth header name must contain only ASCII letters, digits, or "-"',
      )
      .refine(
        (v) => !isForbiddenCustomHeaderName(v),
        'Auth header name cannot be host, content-length, transfer-encoding, connection, or X-AGY-*',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableAuthHeaderPrefixSchema = z.union([
  z.null(),
  z
    .string()
    .max(32, 'Auth header prefix must be at most 32 characters')
    .refine(
      (v) => !/[\r\n\0]/.test(v),
      'Auth header prefix must not contain CR, LF, or NUL characters',
    )
    .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE),
]);

const PrivateEndpointHostPatternSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(
    isAllowedPrivateHostPatternSyntax,
    'Must be a valid private hostname, wildcard (*.domain), or non-metadata IP/CIDR block',
  )
  .transform((v) => normalizeHostPattern(v));

const AllowedPrivateEndpointHostsSchema = z
  .array(PrivateEndpointHostPatternSchema)
  .max(100)
  .transform((arr) => Array.from(new Set(arr)));

const OptionalNullableUpstreamModelIdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(v),
        'Upstream model ID must contain only letters, digits, and . _ : / @ -',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableVertexProjectSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(128)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => GCP_PROJECT_ID_REGEX.test(v),
        'Vertex project must be a valid lowercase Google Cloud project ID',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableVertexLocationSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(64)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => SAFE_VERTEX_LOCATION_REGEX.test(v),
        'Vertex location must be a valid GCP region or "global" (e.g. us-central1, global)',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const SafePublisherSlugSchema = z
  .string()
  .refine((v) => !/[\r\n\0]/.test(v), 'publisher must not contain control characters')
  .transform((v) => v.trim())
  .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
  .refine(
    (v) => SAFE_PUBLISHER_SLUG_REGEX.test(v) && !v.includes('..'),
    'publisher must match /^[a-z0-9][a-z0-9._-]{0,63}$/i and contain no path traversal',
  );

const SafeModelGardenSlugSchema = z
  .string()
  .refine((v) => !/[\r\n\0]/.test(v), 'modelSlug must not contain control characters')
  .transform((v) => v.trim())
  .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
  .refine(
    (v) => SAFE_MODEL_GARDEN_SLUG_REGEX.test(v) && !v.includes('..'),
    'modelSlug must match /^[a-z0-9][a-z0-9._-]{0,127}$/i and contain no path traversal',
  );

const SafeVertexLocationParamSchema = z
  .string()
  .refine((v) => !/[\r\n\0]/.test(v), 'location must not contain control characters')
  .transform((v) => v.trim())
  .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
  .refine(
    (v) => SAFE_VERTEX_LOCATION_REGEX.test(v),
    'location must be a valid GCP region or "global" (e.g. global, us-central1)',
  );

const OptionalVertexProjectIdParamSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .refine((v) => !/[\r\n\0]/.test(v), 'projectId must not contain control characters')
      .transform((v) => v.trim())
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => GCP_PROJECT_ID_REGEX.test(v),
        'projectId must be a valid lowercase Google Cloud project ID',
      ),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const OptionalNullablePublisherIdSchema = z
  .union([
    z.literal(''),
    z.null(),
    SafePublisherSlugSchema.transform((v) => v.toLowerCase()),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullablePartnerServiceNameSchema = z.union([
  z.null(),
  z
    .string()
    .refine((v) => !/[\r\n\0]/.test(v), 'partnerServiceName must not contain control characters')
    .transform((v) => v.trim())
    .refine((v) => v === '' || !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
    .refine(
      (v) =>
        v === '' ||
        (SAFE_PARTNER_SERVICE_NAME_REGEX.test(v) && !/\.\.|-\.|\.-/.test(v)),
      'partnerServiceName must match /^[a-z0-9][a-z0-9.-]{1,120}\\.cloudpartnerservices\\.goog$/i',
    )
    .transform((v) => (v === '' ? null : v.toLowerCase())),
]);

const OptionalNullableVertexEndpointIdSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .max(256)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) =>
          /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v) ||
          /^projects\/[a-z0-9-]{4,64}\/locations\/[a-z][a-z0-9-]{1,63}\/endpoints\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(
            v,
          ),
        'Vertex endpoint ID must be an endpoint ID or projects/<project>/locations/<location>/endpoints/<id>',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableApiVersionSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v),
        'API version must contain only letters, digits, ".", "_", or "-"',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableCredentialIdSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(1).max(128)])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableLiteLlmIdentifierSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE)
      .refine(
        (v) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v),
        'Identifier must contain only letters, digits, ".", "_", or "-"',
      ),
  ])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableDeprecationNoticeSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(1).max(500)])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableModelIdRefSchema = z
  .union([z.literal(''), z.null(), SlugIdSchema])
  .transform((val) => (val === '' ? null : val));

const OptionalVerificationTokenSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(8)
      .max(2048)
      .refine((v) => !containsEnvInterpolation(v), NO_ENV_INTERPOLATION_MESSAGE),
  ])
  .transform((val) => (val === '' || val === null ? undefined : val))
  .optional();

const PilotTeamIdsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(100)
  .transform((arr) => Array.from(new Set(arr)));

const OptionalNullableSourceIdSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(1).max(64)])
  .transform((val) => (val === '' ? null : val));

const NormalizedDomainSchema = z
  .string()
  .trim()
  .transform((v) => v.toLowerCase().replace(/^@+/, ''))
  .refine(
    (v) =>
      v.length >= 3 &&
      v.length <= 128 &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(v),
    'Must be a valid domain name (e.g. corp.example.com)',
  );

const OptionalQueryBooleanSchema = z
  .union([
    z.boolean(),
    z
      .string()
      .trim()
      .refine(
        (v) => v === '' || ['true', 'false', '1', '0'].includes(v.toLowerCase()),
        'Must be a boolean ("true" or "false")',
      ),
  ])
  .transform((val): boolean | undefined => {
    if (typeof val === 'boolean') return val;
    const lower = val.toLowerCase();
    if (lower === '') return undefined;
    return lower === 'true' || lower === '1';
  })
  .optional();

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
  expiresAt: z.string().nullable().optional(),
  movedFromBuId: z.string().nullable().optional(),
  movedFromBuName: z.string().nullable().optional(),
  movedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const UserTeamMembershipSchema = z.object({
  membershipId: z.string().min(1),
  userId: z.string().min(1),
  orgId: z.string().min(1),
  buId: z.string().min(1),
  teamId: z.string().min(1),
  teamName: z.string().optional(),
  buName: z.string().optional(),
  membershipType: UserTeamMembershipTypeSchema,
  scopeRole: UserRoleSchema.nullable().optional(),
  source: UserTeamMembershipSourceSchema,
  idpMappingId: z.string().nullable().optional(),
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
  statusSource: UserStatusSourceSchema.optional().default('idp'),
  offboardedAt: z.string().nullable().optional(),
  offboardedReason: z.string().nullable().optional(),
  secondaryTeamIds: z.array(z.string().min(1)).optional(),
  memberships: z.array(UserTeamMembershipSchema).optional(),
  citizenIdHash: z.string().nullable().optional(),
  authoritativeSourceId: z.string().nullable().optional(),
  identityConflict: z.boolean().optional(),
  identityConflictDetail: z.string().nullable().optional(),
  hasLocalPassword: z.boolean().optional(),
  mfaEnabled: z.boolean().optional(),
  mustChangePassword: z.boolean().optional(),
  sessionVersion: z.number().int().min(1).optional(),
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
  expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
});

export const UpdateTeamInputSchema = z.object({
  buId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(2).max(120).optional(),
  managerEmail: z.string().trim().email().optional(),
  litellmTeamId: z.string().trim().max(128).nullable().optional(),
  active: z.boolean().optional(),
  expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
});

export const CreateUserInputSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().min(2).max(120),
  orgId: z.string().trim().min(1),
  buId: z.string().trim().min(1),
  teamId: z.string().trim().min(1),
  role: UserRoleSchema.default('developer'),
  status: UserStatusSchema.default('active'),
  statusSource: UserStatusSourceSchema.optional(),
  idpProvider: IdpProviderSchema.default('entra_id'),
  idpSubject: z.string().trim().min(1).max(200).optional(),
  citizenIdHash: z.string().trim().max(128).nullable().optional(),
  authoritativeSourceId: OptionalNullableSourceIdSchema.optional(),
  identityConflict: z.boolean().optional(),
  identityConflictDetail: z.string().trim().max(500).nullable().optional(),
  monthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  dailyUsdLimit: z.number().min(0).max(100_000).nullable().optional(),
  allowanceSource: AllowanceSourceSchema.optional(),
  password: z.string().min(10).max(128).optional(),
  mustChangePassword: z.boolean().optional(),
});

export const UpdateUserInputSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1).optional(),
  role: UserRoleSchema.optional(),
  status: UserStatusSchema.optional(),
  statusSource: UserStatusSourceSchema.optional(),
  offboardedReason: z.string().trim().max(500).nullable().optional(),
  idpProvider: IdpProviderSchema.optional(),
  idpSubject: z.string().trim().min(1).max(200).optional(),
  citizenIdHash: z.string().trim().max(128).nullable().optional(),
  authoritativeSourceId: OptionalNullableSourceIdSchema.optional(),
  identityConflict: z.boolean().optional(),
  identityConflictDetail: z.string().trim().max(500).nullable().optional(),
  mustChangePassword: z.boolean().optional(),
});

export const AdminSetUserPasswordInputSchema = z.object({
  password: z.string().min(10).max(128),
  mustChangePassword: z.boolean().optional(),
});

export type AdminSetUserPasswordInput = z.infer<typeof AdminSetUserPasswordInputSchema>;

export const SetUserPasswordInputSchema = AdminSetUserPasswordInputSchema;

export type SetUserPasswordInput = AdminSetUserPasswordInput;

export const ChangeOwnPasswordInputSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(10).max(128),
});

export type ChangeOwnPasswordInput = z.infer<typeof ChangeOwnPasswordInputSchema>;

export const AddUserMembershipInputSchema = z.object({
  teamId: z.string().trim().min(1).max(120),
  membershipType: UserTeamMembershipTypeSchema.optional(),
  scopeRole: UserRoleSchema.nullable().optional(),
});

export type AddUserMembershipInput = z.infer<typeof AddUserMembershipInputSchema>;

export const UserOffboardImpactSchema = z.object({
  userId: z.string().min(1),
  email: z.string().min(1),
  displayName: z.string(),
  status: UserStatusSchema,
  activeDevicesCount: z.number().int().min(0),
  activeKeysCount: z.number().int().min(0),
  activeAdminTokensCount: z.number().int().min(0),
  ownedServiceAccountsCount: z.number().int().min(0),
  ownedServiceAccountNames: z.array(z.string()),
  pendingTopupRequestsCount: z.number().int().min(0),
  managedTeams: z.array(
    z.object({
      teamId: z.string().min(1),
      name: z.string(),
    }),
  ),
  managedBus: z.array(
    z.object({
      buId: z.string().min(1),
      name: z.string(),
    }),
  ),
  secondaryMembershipCount: z.number().int().min(0),
  isLastActiveOrgAdmin: z.boolean(),
});

export const ScopeDeleteImpactSchema = z.object({
  scopeType: DeleteImpactScopeTypeSchema,
  scopeId: z.string().min(1),
  name: z.string(),
  childTeamCount: z.number().int().min(0),
  userCount: z.number().int().min(0),
  activeUserCount: z.number().int().min(0),
  offboardedUserCount: z.number().int().min(0),
  secondaryMembershipCount: z.number().int().min(0),
  idpMappingCount: z.number().int().min(0),
  serviceAccountCount: z.number().int().min(0),
  pendingTopupCount: z.number().int().min(0),
  requiresReassignment: z.boolean(),
  isLastProtected: z.boolean(),
  protectedReason: z.string().nullable().optional(),
});

export const DeleteBuInputSchema = z.object({
  reassignToBuId: z.string().trim().min(1).max(120).optional(),
});

export type DeleteBuInput = z.infer<typeof DeleteBuInputSchema>;

export const DeleteTeamInputSchema = z.object({
  reassignToTeamId: z.string().trim().min(1).max(120).optional(),
});

export type DeleteTeamInput = z.infer<typeof DeleteTeamInputSchema>;

export const BulkAssignUsersInputSchema = z
  .object({
    userIds: z.array(z.string().trim().min(1).max(120)).min(1).max(500),
    targetTeamId: z.string().trim().min(1).max(120).optional(),
    targetRole: UserRoleSchema.optional(),
    targetStatus: UserStatusSchema.optional(),
    dryRun: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.targetTeamId || v.targetRole || v.targetStatus), {
    message: 'Provide at least one of targetTeamId, targetRole, or targetStatus',
  });

export type BulkAssignUsersInput = z.infer<typeof BulkAssignUsersInputSchema>;

// ---------------------------------------------------------------------------
// (b) Budget Policy CRUD Schemas
// ---------------------------------------------------------------------------

export const TopUpGrantSchema = z.object({
  requestId: z.string().optional(),
  amountUsd: z.number().min(0),
  expiresAt: z.string(),
  targetPeriod: TopUpTargetPeriodSchema.nullable().optional(),
});

export const BudgetPolicySchema = z.object({
  policyId: z.string().min(1),
  scopeType: ScopeTypeSchema,
  scopeId: z.string().min(1),
  monthlyUsdLimit: z.number().min(0),
  monthlyUncapped: z.boolean().optional(),
  dailyUsdLimit: z.number().min(0).nullable(),
  alertPct1: z.number().int().min(1).max(100),
  alertPct2: z.number().int().min(1).max(100),
  downgradePct: z.number().int().min(1).max(100),
  hardStopPct: z.number().int().min(1).max(100),
  downgradeMap: z.record(z.string(), z.string()),
  tempTopupUsd: z.number().min(0),
  tempTopupExpiresAt: z.string().nullable(),
  activeTopupGrants: z.array(TopUpGrantSchema).optional(),
  resetTimezone: z.string().min(1),
  tpmLimit: z.number().int().positive().nullable().optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  maxParallelRequests: z.number().int().positive().nullable().optional(),
  allowedModelIds: z.array(SlugIdSchema).max(64).nullable().optional(),
  allowedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
  blockedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
  blockedTools: OptionalNullableGovernanceIdentifierListSchema,
  maxToolSchemaEstTokens: z.number().int().min(0).max(10_000_000).nullable().optional(),
  maxInputTokensPerRequest: z.number().int().min(0).max(10_000_000).nullable().optional(),
  maxCostUsdPerRequest: z.number().min(0).max(100_000).nullable().optional(),
  enforcementMode: BudgetEnforcementModeSchema.optional(),
  defaultMemberDailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
  defaultMemberMonthlyUsdLimit: z.number().min(0).max(10_000_000).nullable().optional(),
  defaultMemberMonthlyUncapped: z.boolean().nullable().optional(),
  allowanceSource: AllowanceSourceSchema.optional(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string(),
});

export const UpsertBudgetPolicyInputSchema = z
  .object({
    monthlyUsdLimit: z.number().min(0).max(10_000_000),
    monthlyUncapped: z.boolean().optional(),
    dailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
    alertPct1: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct1),
    alertPct2: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct2),
    downgradePct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.downgradePct),
    hardStopPct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.hardStopPct),
    downgradeMap: z.record(z.string(), z.string()).optional(),
    tempTopupUsd: z.number().min(0).max(1_000_000).optional(),
    tempTopupExpiresAt: OptionalNullableIsoDatetimeSchema.optional(),
    activeTopupGrants: z.array(TopUpGrantSchema).optional(),
    resetTimezone: z.string().trim().min(1).max(64).default('UTC'),
    tpmLimit: z.number().int().min(1_000).max(100_000_000).nullable().optional(),
    rpmLimit: z.number().int().min(1).max(100_000).nullable().optional(),
    maxParallelRequests: z.number().int().min(1).max(1_000).nullable().optional(),
    allowedModelIds: z.array(SlugIdSchema).max(64).nullable().optional(),
    allowedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
    blockedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
    blockedTools: OptionalNullableGovernanceIdentifierListSchema,
    maxToolSchemaEstTokens: z.number().int().min(0).max(10_000_000).nullable().optional(),
    maxInputTokensPerRequest: z.number().int().min(0).max(10_000_000).nullable().optional(),
    maxCostUsdPerRequest: z.number().min(0).max(100_000).nullable().optional(),
    enforcementMode: BudgetEnforcementModeSchema.optional(),
    defaultMemberDailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
    defaultMemberMonthlyUsdLimit: z.number().min(0).max(10_000_000).nullable().optional(),
    defaultMemberMonthlyUncapped: z.boolean().nullable().optional(),
    allowanceSource: AllowanceSourceSchema.optional(),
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

export const UpsertBudgetPolicySchema = UpsertBudgetPolicyInputSchema;
export const UpdateBudgetPolicySchema = UpsertBudgetPolicyInputSchema;
export const UpdateBudgetPolicyInputSchema = UpsertBudgetPolicyInputSchema;

export const BulkApplyBudgetInputSchema = z
  .object({
    orgWide: z.boolean().optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
    buId: z.string().trim().min(1).max(128).optional(),
    userIds: z.array(z.string().trim().min(1).max(128)).max(5000).optional(),
    monthlyUsdLimit: z.number().min(0).max(10_000_000).optional(),
    monthlyUncapped: z.boolean().optional(),
    dailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
    dailyCapMode: BulkApplyDailyCapModeSchema.optional(),
    resetToInherited: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    alertPct1: z.number().int().min(1).max(100).optional(),
    alertPct2: z.number().int().min(1).max(100).optional(),
    downgradePct: z.number().int().min(1).max(100).optional(),
    hardStopPct: z.number().int().min(1).max(100).optional(),
  })
  .refine(
    (val) =>
      Boolean(
        val.orgWide === true ||
          val.teamId ||
          val.buId ||
          (val.userIds && val.userIds.length > 0),
      ),
    {
      message: 'Specify orgWide, teamId, buId, or userIds for bulk cap application',
    },
  )
  .refine(
    (val) =>
      val.resetToInherited === true ||
      val.monthlyUncapped === true ||
      val.monthlyUsdLimit !== undefined,
    {
      message: 'monthlyUsdLimit is required unless resetToInherited or monthlyUncapped is true',
      path: ['monthlyUsdLimit'],
    },
  );

export const BulkApplyCapInputSchema = BulkApplyBudgetInputSchema;

export const DeveloperAllowanceOverrideScopeSchema = z.object({
  scopeType: z.enum(['bu', 'team']),
  scopeId: z.string().min(1),
  scopeName: z.string().min(1),
  parentName: z.string().optional(),
  dailyUsdLimit: z.number().min(0).max(500_000).nullable(),
  monthlyUsdLimit: z.number().min(0).max(10_000_000).nullable(),
  monthlyUncapped: z.boolean(),
  activeUserCount: z.number().int().min(0),
  inheritingUserCount: z.number().int().min(0),
});

export const PendingDeveloperAllowanceDefaultSchema = z.object({
  dailyUsdLimit: z.number().min(0).max(500_000).nullable(),
  monthlyUsdLimit: z.number().min(0).max(10_000_000),
  monthlyUncapped: z.boolean(),
  resetCustomOverrides: z.boolean(),
  effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  updatedBy: z.string().nullable(),
  setAt: z.string(),
});

export const DeveloperAllowanceAlreadyOverUserSchema = z.object({
  userId: z.string().min(1),
  email: z.string(),
  displayName: z.string(),
  todaySpendUsd: z.number().min(0),
});

export const DeveloperAllowanceDefaultsResponseSchema = z.object({
  orgId: z.string().min(1),
  orgName: z.string().min(1),
  dailyUsdLimit: z.number().min(0).max(500_000).nullable(),
  monthlyUsdLimit: z.number().min(0).max(10_000_000),
  monthlyUncapped: z.boolean(),
  totalActiveUsers: z.number().int().min(0),
  inheritingCompanyCount: z.number().int().min(0),
  inheritingScopeOverrideCount: z.number().int().min(0),
  customOverrideCount: z.number().int().min(0),
  scopeOverrides: z.array(DeveloperAllowanceOverrideScopeSchema),
  pendingDefault: PendingDeveloperAllowanceDefaultSchema.nullable().optional(),
});

export const UpdateDeveloperAllowanceDefaultsSchema = z.object({
  dailyUsdLimit: z.number().min(0).max(500_000).nullable(),
  monthlyUsdLimit: z.number().min(0).max(10_000_000),
  monthlyUncapped: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  resetCustomOverrides: z.boolean().optional(),
  effectiveMode: z.enum(['immediate', 'tomorrow']).optional(),
});

export const UpdateDeveloperAllowanceDefaultsInputSchema = UpdateDeveloperAllowanceDefaultsSchema;

export const DeveloperAllowanceSampleUserSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string(),
  email: z.string(),
  teamName: z.string(),
  currentDailyUsd: z.number().min(0).nullable(),
  currentMonthlyUsd: z.number().min(0),
  nextDailyUsd: z.number().min(0).nullable(),
  nextMonthlyUsd: z.number().min(0),
});

export const UpdateDeveloperAllowanceDefaultsResponseSchema =
  DeveloperAllowanceDefaultsResponseSchema.extend({
    dryRun: z.boolean(),
    affectedCount: z.number().int().min(0),
    preservedCustomCount: z.number().int().min(0),
    preservedLowerOverrideCount: z.number().int().min(0),
    sampleUsers: z.array(DeveloperAllowanceSampleUserSchema).optional(),
    alreadyOverNewLimitCount: z.number().int().min(0).optional(),
    sampleAlreadyOverUsers: z.array(DeveloperAllowanceAlreadyOverUserSchema).optional(),
    scheduledForDate: z.string().nullable().optional(),
    undoToken: z.string().nullable().optional(),
  });

export const SharedPoolNoticeSchema = z.object({
  scope: z.enum(['team', 'bu', 'org']),
  scopeName: z.string().optional(),
  teamId: z.string().nullable().optional(),
  teamName: z.string().nullable().optional(),
  state: z.enum(['downgraded', 'blocked']),
  downgradeModelName: z.string().nullable().optional(),
});

export const PersonalAllowanceMetaSchema = z.object({
  source: EffectiveAllowanceSourceSchema,
  sourceScopeName: z.string().min(1),
  safeDailyPaceUsd: z.number().min(0).nullable(),
  daysRemainingInPeriod: z.number().int().min(1),
});

export const UsageTimeRangeSchema = z.enum([
  '1d',
  '7d',
  '14d',
  '30d',
  '90d',
  'mtd',
  'last_month',
  'qtd',
  'ytd',
  '12m',
  'custom',
]);

const BillingMonthParamSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM')
  .optional();

export const OverviewQuerySchema = z.object({
  range: UsageTimeRangeSchema.default('14d'),
  month: BillingMonthParamSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  scopeType: z.enum(['org', 'bu', 'team']).optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  source: TelemetrySourceIdSchema.default('all'),
});

const normalizeOptionalAllFilter = (val: unknown): unknown => {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'all') {
    return undefined;
  }
  return trimmed;
};

/** An amount in US dollars from an address. An empty value counts as no limit. */
const OptionalSpendBoundSchema = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.coerce.number().finite().min(0).optional(),
);

export const PaginatedUsersQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  buId: z.string().trim().max(128).optional(),
  teamId: z.string().trim().max(128).optional(),
  role: UserRoleSchema.optional(),
  userStatus: z.preprocess(normalizeOptionalAllFilter, UserStatusSchema.optional()),
  budgetStatus: z.preprocess(normalizeOptionalAllFilter, BudgetStatusSchema.optional()),
  idpProvider: z
    .union([z.literal(''), IdpProviderSchema])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  sourceId: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  hasConflict: OptionalQueryBooleanSchema,
  /** Spend this month from this amount up to, but not including, `maxSpendUsd`. */
  minSpendUsd: OptionalSpendBoundSchema,
  maxSpendUsd: OptionalSpendBoundSchema,
  sortBy: z
    .enum([
      'spend_desc',
      'utilization_desc',
      'requests_desc',
      'name_asc',
      'role_asc',
      'offboarded_desc',
    ])
    .default('spend_desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const UsersQuerySchema = PaginatedUsersQuerySchema;

export const UsageAnalyticsQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('mtd'),
  month: BillingMonthParamSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  source: TelemetrySourceIdSchema.default('all'),
  provider: ModelProviderFilterSchema.default('all'),
  modelId: z.string().trim().max(128).optional(),
  clientSurface: z.string().trim().max(64).optional(),
  childSearch: z.string().trim().max(120).optional(),
  childSort: z.enum(['spend_desc', 'tokens_desc', 'requests_desc', 'name_asc']).default('spend_desc'),
  childPage: z.coerce.number().int().min(1).default(1),
  childPageSize: z.coerce.number().int().min(1).max(1000).default(25),
});

export const ScopeBudgetMetricsSchema = z.object({
  policy: BudgetPolicySchema,
  monthlySpendUsd: z.number(),
  monthlySpendMicroUsd: z.number(),
  inflightUsd: z.number(),
  baseLimitUsd: z.number(),
  activeTopupUsd: z.number(),
  effectiveLimitUsd: z.number(),
  monthlyUncapped: z.boolean().optional(),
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
    activeDeviceCount: z.number().int().min(0).optional(),
    hasActiveWorkstation: z.boolean().optional(),
    linkedIdentitiesCount: z.number().int().min(0).optional(),
    linkedProviders: z.array(IdpProviderSchema).optional(),
    authoritativeSourceName: z.string().nullable().optional(),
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

export const ModelDetectedLimitsSchema = z.object({
  contextWindowTokens: z.number().int().min(0).nullable(),
  maxOutputTokens: z.number().int().min(0).nullable(),
  supportsImages: z.boolean().nullable(),
  supportsTools: z.boolean().nullable(),
});

export const ModelCatalogEntrySchema = z.object({
  modelId: SlugIdSchema,
  displayName: z.string().trim().min(2).max(120),
  provider: ModelProviderSchema,
  publisherId: z.string().nullable().optional(),
  tier: ModelTierSchema,
  enabled: z.boolean(),
  inputUsdPer1m: z.number().min(0).max(10_000),
  outputUsdPer1m: z.number().min(0).max(10_000),
  cachedInputUsdPer1m: z.number().min(0).max(10_000),
  cacheWriteUsdPer1m: CacheWriteUsdPer1mSchema,
  cacheWriteEffectiveAt: z.string().nullable().optional(),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000),
  longContextThreshold: z.number().int().min(0).max(10_000_000),
  longContextMultiplier: z.number().min(1).max(20),
  downgradeTargetModelId: z.string().trim().min(1).nullable(),
  fallbackModelIds: z.array(z.string()).nullable().optional(),
  effortLevels: EffortLevelsOverrideSchema,
  contextWindowTokens: ContextWindowTokensOverrideSchema,
  maxOutputTokens: MaxOutputTokensOverrideSchema,
  supportsImages: z.boolean().nullable().optional(),
  detectedLimits: ModelDetectedLimitsSchema.nullable().optional(),
  servedByGateway: z.boolean().optional(),
  deploymentBackend: ModelDeploymentBackendSchema.optional(),
  wireProtocol: ModelWireProtocolSchema.optional(),
  upstreamModelId: z.string().nullable().optional(),
  vertexProject: z.string().nullable().optional(),
  vertexLocation: z.string().nullable().optional(),
  vertexEndpointId: z.string().nullable().optional(),
  apiBase: z.string().nullable().optional(),
  apiVersion: z.string().nullable().optional(),
  awsRegion: z.string().nullable().optional(),
  extraHeaders: z.record(z.string(), z.string()).nullable().optional(),
  authHeaderName: z.string().nullable().optional(),
  authHeaderPrefix: z.string().nullable().optional(),
  allowKeylessAuth: z.boolean().optional(),
  credentialId: z.string().nullable().optional(),
  credentialName: z.string().nullable().optional(),
  litellmModelId: z.string().nullable().optional(),
  lifecycleStatus: ModelLifecycleStatusSchema.optional(),
  egressBoundary: ModelEgressBoundarySchema.optional(),
  billingReconciliation: ModelBillingReconciliationSchema.optional(),
  pilotTeamIds: z.array(z.string()).optional(),
  deprecationNotice: z.string().nullable().optional(),
  replacementModelId: z.string().nullable().optional(),
  complianceApprovedBy: z.string().nullable().optional(),
  complianceApprovedAt: z.string().nullable().optional(),
  lastLiveTestAt: z.string().nullable().optional(),
  lastLiveTestStatus: ModelLiveTestStatusSchema.nullable().optional(),
  lastLiveTestLatencyMs: z.number().min(0).nullable().optional(),
  lastLiveTestError: z.string().nullable().optional(),
  lastLiveTestRemediation: z.string().nullable().optional(),
  routeSyncStatus: ModelRouteSyncStatusSchema.optional(),
  updatedAt: z.string().optional(),
});

const CreateModelCatalogFieldsSchema = z.object({
  modelId: CanonicalModelIdSchema,
  displayName: z.string().trim().min(2).max(120),
  provider: ModelProviderSchema,
  publisherId: OptionalNullablePublisherIdSchema.optional(),
  tier: ModelTierSchema,
  enabled: z.boolean().default(true),
  inputUsdPer1m: z.number().min(0).max(10_000),
  outputUsdPer1m: z.number().min(0).max(10_000),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).default(0),
  cacheWriteUsdPer1m: CacheWriteUsdPer1mSchema,
  cacheWriteEffectiveAt: CacheWriteEffectiveAtSchema,
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).default(0),
  longContextThreshold: z.number().int().min(0).max(10_000_000).default(200_000),
  longContextMultiplier: z.number().min(1).max(20).default(1.0),
  downgradeTargetModelId: z.string().trim().min(1).nullable().default(null),
  fallbackModelIds: z
    .array(SlugIdSchema)
    .max(16)
    .transform((arr) => Array.from(new Set(arr)))
    .nullable()
    .optional(),
  effortLevels: EffortLevelsOverrideSchema,
  contextWindowTokens: ContextWindowTokensOverrideSchema,
  maxOutputTokens: MaxOutputTokensOverrideSchema,
  supportsImages: z.boolean().nullable().optional(),
  deploymentBackend: ModelDeploymentBackendSchema.optional(),
  wireProtocol: ModelWireProtocolSchema.optional(),
  upstreamModelId: OptionalNullableUpstreamModelIdSchema.optional(),
  vertexProject: OptionalNullableVertexProjectSchema.optional(),
  vertexLocation: OptionalNullableVertexLocationSchema.optional(),
  vertexEndpointId: OptionalNullableVertexEndpointIdSchema.optional(),
  apiBase: OptionalNullableSafeApiBaseSchema.optional(),
  apiVersion: OptionalNullableApiVersionSchema.optional(),
  awsRegion: OptionalNullableAwsRegionSchema.optional(),
  extraHeaders: OptionalNullableExtraHeadersSchema.optional(),
  authHeaderName: OptionalNullableAuthHeaderNameSchema.optional(),
  authHeaderPrefix: OptionalNullableAuthHeaderPrefixSchema.optional(),
  allowKeylessAuth: z.boolean().optional().default(false),
  credentialId: OptionalNullableCredentialIdSchema.optional(),
  credentialName: z
    .union([z.literal(''), z.null(), z.string().trim().max(120)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  lifecycleStatus: ModelLifecycleStatusSchema.optional(),
  egressBoundary: ModelEgressBoundarySchema.optional(),
  billingReconciliation: ModelBillingReconciliationSchema.optional(),
  pilotTeamIds: PilotTeamIdsSchema.optional(),
  deprecationNotice: OptionalNullableDeprecationNoticeSchema.optional(),
  replacementModelId: OptionalNullableModelIdRefSchema.optional(),
  verificationToken: OptionalVerificationTokenSchema,
  enforcePreFlightCheck: z.boolean().optional(),
  complianceAcknowledged: z.boolean().optional(),
  inlineApiKey: OptionalInlineApiKeySchema,
});

export const CreateModelCatalogInputSchema =
  CreateModelCatalogFieldsSchema.superRefine(refuseModelLimitsConflict);

const UpdateModelCatalogFieldsSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  provider: ModelProviderSchema.optional(),
  publisherId: OptionalNullablePublisherIdSchema.optional(),
  tier: ModelTierSchema.optional(),
  enabled: z.boolean().optional(),
  inputUsdPer1m: z.number().min(0).max(10_000).optional(),
  outputUsdPer1m: z.number().min(0).max(10_000).optional(),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).optional(),
  cacheWriteUsdPer1m: CacheWriteUsdPer1mSchema,
  cacheWriteEffectiveAt: CacheWriteEffectiveAtSchema,
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).optional(),
  longContextThreshold: z.number().int().min(0).max(10_000_000).optional(),
  longContextMultiplier: z.number().min(1).max(20).optional(),
  downgradeTargetModelId: z.string().trim().min(1).nullable().optional(),
  fallbackModelIds: z
    .array(SlugIdSchema)
    .max(16)
    .transform((arr) => Array.from(new Set(arr)))
    .nullable()
    .optional(),
  effortLevels: EffortLevelsOverrideSchema,
  contextWindowTokens: ContextWindowTokensOverrideSchema,
  maxOutputTokens: MaxOutputTokensOverrideSchema,
  supportsImages: z.boolean().nullable().optional(),
  deploymentBackend: ModelDeploymentBackendSchema.optional(),
  wireProtocol: ModelWireProtocolSchema.optional(),
  upstreamModelId: OptionalNullableUpstreamModelIdSchema.optional(),
  vertexProject: OptionalNullableVertexProjectSchema.optional(),
  vertexLocation: OptionalNullableVertexLocationSchema.optional(),
  vertexEndpointId: OptionalNullableVertexEndpointIdSchema.optional(),
  apiBase: OptionalNullableSafeApiBaseSchema.optional(),
  apiVersion: OptionalNullableApiVersionSchema.optional(),
  awsRegion: OptionalNullableAwsRegionSchema.optional(),
  extraHeaders: OptionalNullableExtraHeadersSchema.optional(),
  authHeaderName: OptionalNullableAuthHeaderNameSchema.optional(),
  authHeaderPrefix: OptionalNullableAuthHeaderPrefixSchema.optional(),
  allowKeylessAuth: z.boolean().optional(),
  credentialId: OptionalNullableCredentialIdSchema.optional(),
  credentialName: z
    .union([z.literal(''), z.null(), z.string().trim().max(120)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  lifecycleStatus: ModelLifecycleStatusSchema.optional(),
  egressBoundary: ModelEgressBoundarySchema.optional(),
  billingReconciliation: ModelBillingReconciliationSchema.optional(),
  pilotTeamIds: PilotTeamIdsSchema.optional(),
  deprecationNotice: OptionalNullableDeprecationNoticeSchema.optional(),
  replacementModelId: OptionalNullableModelIdRefSchema.optional(),
  verificationToken: OptionalVerificationTokenSchema,
  complianceAcknowledged: z.boolean().optional(),
  inlineApiKey: OptionalInlineApiKeySchema,
});

export const UpdateModelCatalogInputSchema =
  UpdateModelCatalogFieldsSchema.superRefine(refuseModelLimitsConflict);

export const CreateModelInputSchema = CreateModelCatalogInputSchema;
export const UpdateModelInputSchema = UpdateModelCatalogInputSchema;

export const ModelRoutingRuleOverrideSchema = z
  .object({
    modelId: CanonicalModelIdSchema,
    downgradeTargetModelId: DowngradeTargetModelIdSchema.optional(),
    fallbackModelIds: FallbackModelIdsSchema.optional(),
  })
  .refine(
    (val) =>
      !val.downgradeTargetModelId ||
      val.downgradeTargetModelId === NO_DOWNGRADE_SENTINEL ||
      val.downgradeTargetModelId !== val.modelId,
    {
      message: 'A model cannot downgrade to itself',
      path: ['downgradeTargetModelId'],
    },
  );

export const ModelRoutingRuleItemSchema = z.object({
  modelId: z.string().min(1),
  downgradeTargetModelId: z.string().trim().min(1).nullable(),
  fallbackModelIds: z.array(z.string()).max(16),
  displayName: z.string().optional(),
  provider: ModelProviderSchema.optional(),
  tier: ModelTierSchema.optional(),
  enabled: z.boolean().optional(),
  inputUsdPer1m: z.number().min(0).optional(),
  outputUsdPer1m: z.number().min(0).optional(),
  effectiveDowngradeModelId: z.string().nullable().optional(),
  effectiveDowngradeSource: z.enum(['global', 'custom', 'never', 'economy_floor']).optional(),
  effectiveFallbackModelIds: z.array(z.string()).max(16).optional(),
  downgradeSavingsPct: z.number().nullable().optional(),
});

export const ModelRoutingRulesResponseSchema = z.object({
  autoDowngradeEnabled: z.boolean(),
  defaultDowngradeModelId: z.string().nullable(),
  defaultFallbackModelIds: z.array(z.string()).max(16),
  downgradeThresholdPct: z.number().int().min(1).max(100),
  items: z.array(ModelRoutingRuleItemSchema),
  updatedAt: z.string().optional(),
});

export const UpdateModelRoutingRulesSchema = z.object({
  autoDowngradeEnabled: z.boolean().optional(),
  defaultDowngradeModelId: z
    .union([z.literal(''), z.null(), CanonicalModelIdSchema])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  defaultFallbackModelIds: FallbackModelIdsSchema.optional(),
  downgradeThresholdPct: z.number().int().min(1).max(100).optional(),
  overrides: z.array(ModelRoutingRuleOverrideSchema).max(200).optional(),
});

export const UpdateModelRoutingRulesInputSchema = UpdateModelRoutingRulesSchema;

export const ProviderCredentialSchema = z.object({
  credentialId: z.string().min(1),
  name: z.string().min(1),
  provider: ModelProviderSchema,
  storageMode: ProviderCredentialStorageModeSchema,
  secretManagerRef: z.string().nullable(),
  maskedKeyPreview: z.string().nullable(),
  keyFingerprintSha256: z.string().nullable(),
  litellmCredentialName: z.string().nullable(),
  apiBase: z.string().nullable(),
  apiVersion: z.string().nullable(),
  status: ProviderCredentialStatusSchema,
  lastTestedAt: z.string().nullable(),
  lastTestStatus: z.enum(['passed', 'failed']).nullable(),
  lastTestMessage: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  boundModelCount: z.number().int().min(0).optional(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreateProviderCredentialInputSchema = z
  .object({
    credentialId: SlugIdSchema.optional(),
    name: z.string().trim().min(2).max(120),
    provider: ModelProviderSchema,
    storageMode: ProviderCredentialStorageModeSchema,
    secretManagerRef: OptionalNullableSecretManagerRefSchema.optional().default(null),
    apiKey: OptionalNullableWriteOnlyApiKeySchema.optional().default(null),
    litellmCredentialName: OptionalNullableLiteLlmIdentifierSchema.optional().default(null),
    apiBase: OptionalNullableSafeApiBaseSchema.optional().default(null),
    apiVersion: OptionalNullableApiVersionSchema.optional().default(null),
    expiresAt: OptionalNullableIsoDatetimeSchema.optional().default(null),
  })
  .superRefine((val, ctx) => {
    if (val.storageMode === 'gcp_secret_manager' && !val.secretManagerRef) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secretManagerRef'],
        message: 'secretManagerRef is required when storageMode is gcp_secret_manager',
      });
    }
    if (val.storageMode === 'litellm_encrypted_vault' && !val.apiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'apiKey is required when storageMode is litellm_encrypted_vault',
      });
    }
    if (val.storageMode !== 'litellm_encrypted_vault' && val.apiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'Raw apiKey is only permitted when storageMode is litellm_encrypted_vault',
      });
    }
  });

export const UpdateProviderCredentialInputSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    provider: ModelProviderSchema.optional(),
    storageMode: ProviderCredentialStorageModeSchema.optional(),
    secretManagerRef: OptionalNullableSecretManagerRefSchema.optional(),
    litellmCredentialName: OptionalNullableLiteLlmIdentifierSchema.optional(),
    apiBase: OptionalNullableSafeApiBaseSchema.optional(),
    apiVersion: OptionalNullableApiVersionSchema.optional(),
    status: ProviderCredentialStatusSchema.optional(),
    expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.storageMode === 'gcp_secret_manager' && val.secretManagerRef === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secretManagerRef'],
        message: 'secretManagerRef cannot be cleared when storageMode is gcp_secret_manager',
      });
    }
  });

export const RotateProviderCredentialInputSchema = z
  .object({
    secretManagerRef: OptionalNullableSecretManagerRefSchema.optional(),
    apiKey: OptionalNullableWriteOnlyApiKeySchema.optional(),
    expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
    reason: z.string().trim().min(2).max(250).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.secretManagerRef && !val.apiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'Specify a new secretManagerRef or apiKey to rotate this credential',
      });
    }
    if (val.secretManagerRef && val.apiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'Provide either secretManagerRef or apiKey, not both',
      });
    }
  });

export const TestProviderCredentialInputSchema = z
  .object({
    credentialId: OptionalNullableCredentialIdSchema.optional(),
    provider: ModelProviderSchema.optional(),
    storageMode: ProviderCredentialStorageModeSchema.optional(),
    secretManagerRef: OptionalNullableSecretManagerRefSchema.optional(),
    apiKey: OptionalNullableWriteOnlyApiKeySchema.optional(),
    apiBase: OptionalNullableSafeApiBaseSchema.optional(),
    apiVersion: OptionalNullableApiVersionSchema.optional(),
    probeModelId: OptionalNullableUpstreamModelIdSchema.optional(),
    persistStatus: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.credentialId && val.storageMode) {
      if (val.storageMode === 'gcp_secret_manager' && !val.secretManagerRef) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['secretManagerRef'],
          message: 'secretManagerRef is required when storageMode is gcp_secret_manager',
        });
      }
      if (val.storageMode === 'litellm_encrypted_vault' && !val.apiKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['apiKey'],
          message: 'apiKey is required when storageMode is litellm_encrypted_vault',
        });
      }
    }
    if (val.storageMode && val.storageMode !== 'litellm_encrypted_vault' && val.apiKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'Raw apiKey is only permitted when storageMode is litellm_encrypted_vault',
      });
    }
  });

export const ProviderCredentialTestResponseSchema = z.object({
  ok: z.boolean(),
  storageMode: ProviderCredentialStorageModeSchema,
  latencyMs: z.number().min(0),
  message: z.string(),
  maskedKeyPreview: z.string().nullable().optional(),
  discoveredUpstreamModels: z.array(z.string()).optional(),
  remediation: z.string().nullable().optional(),
});

export const ModelOnboardingReadinessCheckSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  severity: z.enum(['critical', 'warning', 'info']),
  status: z.enum(['pass', 'warn', 'fail']),
  latencyMs: z.number().min(0).optional(),
  detail: z.string(),
  remediation: z.string().nullable().optional(),
});

export const ExpiringCredentialAlertSchema = z.object({
  credentialId: z.string().min(1),
  displayName: z.string().min(1),
  provider: z.string().min(1),
  expiresAt: z.string().min(1),
  expired: z.boolean(),
  daysRemaining: z.number().int().min(0),
});

export const ModelOnboardingReadinessResponseSchema = z.object({
  overallStatus: z.enum(['completed', 'degraded', 'blocked']),
  readyToOnboard: z.boolean(),
  checkedAt: z.string(),
  checks: z.array(ModelOnboardingReadinessCheckSchema),
  gatewayStoreModelInDb: z.boolean(),
  allowManagedVaultApiKeys: z.boolean(),
  allowPrivateVpcEndpoints: z.boolean().optional(),
  defaultGcpProjectId: z.string().nullable(),
  defaultGcpRegion: z.string(),
  activeModelArmorMode: ModelArmorModeSchema,
  expiringCredentials: z.array(ExpiringCredentialAlertSchema).optional(),
});

export const ModelCandidateTestCheckSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  severity: z.enum(['critical', 'warning', 'info']),
  status: z.enum(['pass', 'warn', 'fail', 'skipped']),
  latencyMs: z.number().min(0).optional(),
  detail: z.string(),
  remediation: z.string().nullable().optional(),
  rawDetail: z.string().nullable().optional(),
});

export const ModelCandidateTestInputSchema = z.object({
  modelId: CanonicalModelIdSchema,
  displayName: z.string().trim().min(2).max(120).optional(),
  provider: ModelProviderSchema,
  publisherId: OptionalNullablePublisherIdSchema.optional(),
  tier: ModelTierSchema.optional(),
  deploymentBackend: ModelDeploymentBackendSchema.default('vertex_model_garden_maas'),
  wireProtocol: ModelWireProtocolSchema.optional(),
  upstreamModelId: OptionalNullableUpstreamModelIdSchema.optional(),
  vertexProject: OptionalNullableVertexProjectSchema.optional(),
  vertexLocation: OptionalNullableVertexLocationSchema.optional(),
  vertexEndpointId: OptionalNullableVertexEndpointIdSchema.optional(),
  apiBase: OptionalNullableSafeApiBaseSchema.optional(),
  apiVersion: OptionalNullableApiVersionSchema.optional(),
  awsRegion: OptionalNullableAwsRegionSchema.optional(),
  extraHeaders: OptionalNullableExtraHeadersSchema.optional(),
  authHeaderName: OptionalNullableAuthHeaderNameSchema.optional(),
  authHeaderPrefix: OptionalNullableAuthHeaderPrefixSchema.optional(),
  allowKeylessAuth: z.boolean().optional().default(false),
  credentialId: OptionalNullableCredentialIdSchema.optional(),
  inlineApiKey: OptionalInlineApiKeySchema,
  inputUsdPer1m: z.number().min(0).max(10_000).optional(),
  outputUsdPer1m: z.number().min(0).max(10_000).optional(),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).optional(),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).optional(),
  longContextThreshold: z.number().int().min(0).max(10_000_000).optional(),
  longContextMultiplier: z.number().min(1).max(20).optional(),
  lifecycleStatus: ModelLifecycleStatusSchema.optional(),
  complianceAcknowledged: z.boolean().optional(),
  allowExisting: z.boolean().optional(),
  probePrompt: z.string().trim().min(1).max(4_000).optional(),
  maxOutputTokens: z.number().int().min(1).max(8_192).optional(),
});

export const ModelCandidateTestResponseSchema = z.object({
  ok: z.boolean(),
  preFlightStatus: ModelPreFlightStatusSchema,
  canPublish: z.boolean(),
  verificationToken: z.string().nullable(),
  verificationExpiresAt: z.string().nullable(),
  specFingerprint: z.string(),
  testedAt: z.string(),
  totalLatencyMs: z.number().min(0),
  completedChecks: z.number().int().min(0),
  totalChecks: z.number().int().min(0),
  checks: z.array(ModelCandidateTestCheckSchema),
  probeResponseText: z.string().optional(),
  probeUsage: z
    .object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      estimatedUsd: z.number().min(0),
    })
    .optional(),
  detectedWireProtocol: ModelWireProtocolSchema,
  egressBoundary: ModelEgressBoundarySchema,
  billingReconciliation: ModelBillingReconciliationSchema,
});

export const ModelGardenPresetSchema = z.object({
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  provider: ModelProviderSchema,
  tier: ModelTierSchema,
  deploymentBackend: ModelDeploymentBackendSchema,
  wireProtocol: ModelWireProtocolSchema,
  upstreamModelId: z.string().min(1),
  defaultLocation: z.string().min(1),
  inputUsdPer1m: z.number().min(0),
  outputUsdPer1m: z.number().min(0),
  cachedInputUsdPer1m: z.number().min(0),
  thinkingOutputUsdPer1m: z.number().min(0),
  longContextThreshold: z.number().int().min(0),
  longContextMultiplier: z.number().min(1),
  description: z.string(),
  isLiveDiscovered: z.boolean().optional(),
  resourceName: z.string().optional(),
  publisher: z.string().min(1).optional(),
  versionId: z.string().min(1).optional(),
  launchStage: ModelGardenLaunchStageSchema.optional(),
  supportedLocations: z.array(z.string().min(1)).optional(),
  pricingSource: ModelGardenPricingSourceSchema.optional(),
  gcpEnablementStatus: ModelGardenEnablementStatusSchema.optional(),
  partnerServiceName: z.string().nullable().optional(),
  consoleEnableUrl: z.string().nullable().optional(),
  requiresDataSharingProvider: ModelGardenDataSharingProviderSchema.nullable().optional(),
  openSourceCategory: z.string().nullable().optional(),
});

export const ModelGardenDedicatedEndpointSchema = z.object({
  endpointId: z.string().min(1),
  displayName: z.string().min(1),
  location: z.string().min(1),
  resourceName: z.string().min(1),
  deployedModelsCount: z.number().int().min(0),
  dedicatedEndpointDns: z.string().trim().min(1).max(512).nullable().optional(),
  dedicatedEndpointEnabled: z.boolean().optional(),
  deployedModels: z
    .array(
      z.object({
        id: z.string().min(1),
        displayName: z.string(),
        model: z.string().optional(),
      }),
    )
    .optional(),
});

export const ModelGardenDiscoveryResponseSchema = z.object({
  projectId: z.string().nullable(),
  location: z.string(),
  liveDiscoveryStatus: z.enum(['live', 'presets_only']),
  liveDiscoveryMessage: z.string().nullable(),
  presets: z.array(ModelGardenPresetSchema),
  dedicatedEndpoints: z.array(ModelGardenDedicatedEndpointSchema),
  serviceUsageChecked: z.boolean().optional(),
  pricingHintsSource: ModelGardenPricingHintsSourceSchema.optional(),
  discoveredPublishers: z.array(z.string().min(1)).optional(),
  cachedAt: z.string().nullable().optional(),
});

export const ModelGardenModelStatusQuerySchema = z.object({
  publisher: SafePublisherSlugSchema,
  modelSlug: SafeModelGardenSlugSchema,
  location: SafeVertexLocationParamSchema.default('global'),
  projectId: OptionalVertexProjectIdParamSchema,
  partnerServiceName: OptionalNullablePartnerServiceNameSchema.optional(),
});

export const ModelGardenModelStatusResponseSchema = z.object({
  publisher: z.string().min(1),
  modelSlug: z.string().min(1),
  location: z.string().min(1),
  projectId: z.string().nullable(),
  gcpEnablementStatus: ModelGardenEnablementStatusSchema,
  eulaAccepted: z.boolean().nullable().optional(),
  partnerServiceName: z.string().nullable().optional(),
  partnerServiceEnabled: z.boolean().nullable().optional(),
  dataSharingEnabledProvider: z.string().nullable().optional(),
  consoleEnableUrl: z.string().nullable().optional(),
  cliCommand: z.string().nullable().optional(),
  canEnableInApp: z.boolean(),
  checkedAt: z.string().min(1),
});

export const EnableModelGardenStepSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  status: EnableModelGardenStepStatusSchema,
  detail: z.string(),
});

export const EnableModelGardenModelInputSchema = z.object({
  publisher: SafePublisherSlugSchema,
  modelSlug: SafeModelGardenSlugSchema,
  location: SafeVertexLocationParamSchema.default('global'),
  projectId: OptionalVertexProjectIdParamSchema,
  partnerServiceName: OptionalNullablePartnerServiceNameSchema.optional(),
  acceptEula: z.boolean().optional(),
  enablePartnerService: z.boolean().optional(),
  enableDataSharingProvider: ModelGardenDataSharingProviderSchema.nullable().optional(),
  confirmDataSharingConsent: z.boolean().optional(),
});

export const EnableModelGardenModelResponseSchema = z.object({
  ok: z.boolean(),
  status: EnableModelGardenStatusSchema,
  steps: z.array(EnableModelGardenStepSchema),
  consoleEnableUrl: z.string().nullable().optional(),
  cliCommand: z.string().nullable().optional(),
  message: z.string(),
});

export const QuickActivateModelGardenInputSchema = z
  .object({
    publisher: SafePublisherSlugSchema,
    modelSlug: SafeModelGardenSlugSchema,
    displayName: z.string().trim().min(2).max(120).optional(),
    modelId: CanonicalModelIdSchema.optional(),
    location: SafeVertexLocationParamSchema.optional(),
    projectId: OptionalVertexProjectIdParamSchema,
    inputUsdPer1m: z.number().min(0).max(10_000).optional(),
    outputUsdPer1m: z.number().min(0).max(10_000).optional(),
    cachedInputUsdPer1m: z.number().min(0).max(10_000).optional(),
    thinkingOutputUsdPer1m: z.number().min(0).max(10_000).optional(),
    tier: ModelTierSchema.optional(),
    lifecycleStatus: z.enum(['active', 'pilot']).optional(),
    pilotTeamIds: PilotTeamIdsSchema.optional(),
    downgradeTargetModelId: DowngradeTargetModelIdSchema.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.lifecycleStatus === 'pilot' && val.pilotTeamIds && val.pilotTeamIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pilotTeamIds'],
        message: 'pilotTeamIds must contain at least one team when explicitly provided for pilot stage',
      });
    }
  });

export const ModelGardenEnablementActionRequiredSchema = z.object({
  code: ModelGardenEnablementActionCodeSchema,
  provider: ModelGardenDataSharingProviderSchema.nullable().optional(),
  partnerServiceName: z.string().nullable().optional(),
  consoleEnableUrl: z.string().nullable().optional(),
  message: z.string().min(1),
  triedLocations: z.array(z.string().min(1)).optional(),
  rawDetail: z.string().nullable().optional(),
});

export const QuickActivateModelGardenResponseSchema = z.object({
  ok: z.boolean(),
  activated: z.boolean(),
  model: ModelCatalogEntrySchema.optional(),
  probe: ModelCandidateTestResponseSchema,
  enablementActionRequired: ModelGardenEnablementActionRequiredSchema.nullable().optional(),
  triedLocations: z.array(z.string().min(1)).optional(),
});

export const PromoteModelLifecycleInputSchema = z
  .object({
    lifecycleStatus: ModelLifecycleStatusSchema,
    pilotTeamIds: PilotTeamIdsSchema.optional(),
    deprecationNotice: OptionalNullableDeprecationNoticeSchema.optional(),
    replacementModelId: OptionalNullableModelIdRefSchema.optional(),
    verificationToken: OptionalVerificationTokenSchema,
    complianceAcknowledged: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.lifecycleStatus === 'pilot' && val.pilotTeamIds && val.pilotTeamIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pilotTeamIds'],
        message: 'pilotTeamIds must contain at least one team when explicitly provided for pilot stage',
      });
    }
  });

// ---------------------------------------------------------------------------
// (d) Operations & Guardrail Settings CRUD Schemas
// ---------------------------------------------------------------------------

export const CodexReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);

export const OpsSettingsSchema = z.object({
  modelArmorMode: ModelArmorModeSchema,
  modelArmorTemplateId: z.string().trim().min(1).max(288),
  modelArmorToolResultPiAction: ModelArmorToolResultPiActionSchema.optional().default('leave_out'),
  failClosedOnRedisError: z.boolean(),
  slackWebhookUrl: z.string().nullable(),
  teamsWebhookUrl: z.string().nullable(),
  alertEmailRecipients: z.array(z.string().email()),
  defaultResetTimezone: z.string().trim().min(1).max(64),
  gatewayPublicHost: z.string().trim().min(1).max(256),
  controlPlaneHost: z.string().trim().min(1).max(256),
  promptAuditRetentionDays: z.number().int().min(1).max(3650),
  autoDowngradeEnabled: z.boolean(),
  defaultDowngradeModelId: z.string().nullable().optional().default(null),
  defaultFallbackModelIds: z.array(z.string()).max(16).optional().default([]),
  allowPhase1StaticKeys: z.boolean().default(false),
  allowManagedVaultApiKeys: z.boolean().optional().default(true),
  allowPrivateVpcEndpoints: z.boolean().optional().default(false),
  allowedPrivateEndpointHosts: AllowedPrivateEndpointHostsSchema.optional().default([]),
  defaultUserMonthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  defaultUserDailyUsdLimit: z.number().min(0).max(100_000).nullable().optional(),
  seatBenchmarkUsdPerUser: z.number().min(0).max(1_000).optional(),
  seatPriceConfirmed: z.boolean().optional(),
  cacheTargetPct: z.number().int().min(10).max(95).optional(),
  runawayHourlyUsdThreshold: z.number().min(1).max(1_000).optional(),
  runawayHourlyReqThreshold: z.number().int().min(5).max(1_000).optional(),
  bqBillingExportTable: z.string().nullable().default(null),
  bqAgyVertexDirectTable: z.string().nullable().optional().default(null),
  bqAgyVertexAuditTable: z.string().nullable().optional().default(null),
  deploymentProfile: DeploymentProfileSchema.optional().default('enterprise'),
  zeroExposureBrokerEnabled: z.boolean().optional().default(true),
  brokerAccessTokenTtlSeconds: z.number().int().min(300).max(3600).optional().default(900),
  brokerRefreshTokenTtlDays: z.number().int().min(1).max(90).optional().default(14),
  maxDevicesPerUser: z.number().int().min(1).max(10).optional().default(2),
  enforceAntigravityClientOnly: z.boolean().optional().default(false),
  requireCitizenIdDedup: z.boolean().optional().default(false),
  distIdeExtensionEnabled: z.boolean().optional().default(true),
  distDesktopInstallerEnabled: z.boolean().optional().default(false),
  distMdmKitsEnabled: z.boolean().optional().default(true),
  distBrowserWorkspaceEnabled: z.boolean().optional().default(false),
  distTerminalAgentEnabled: z.boolean().optional().default(false),
  allowPipeToShellInstallers: z.boolean().optional().default(false),
  primaryDistributionChannel: PrimaryDistributionChannelSchema.optional().default('ide_extension'),
  extensionPublisherId: ExtensionPublisherIdSchema.optional().default(DEFAULT_EXTENSION_PUBLISHER_ID),
  extensionMarketplaceUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
  officialDownloadDomain: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
  hostedCloudIdeUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
  displayCurrency: DisplayCurrencySchema.optional().default('USD'),
  exchangeRateToUsd: z.number().positive().max(100_000).optional().default(1),
  topupAutoApproveMaxUsd: z.number().min(0).max(500_000).nullable().optional().default(null),
  topupBuAdminThresholdUsd: z.number().min(0).max(500_000).nullable().optional().default(null),
  topupOrgAdminThresholdUsd: z.number().min(0).max(500_000).nullable().optional().default(null),
  allowOrgAdminSelfApproval: z.boolean().optional().default(true),
  minClientVersion: z.string().nullable().optional().default(null),
  billingCycleStartDay: z.number().int().min(1).max(28).optional().default(1),
  pendingBillingCycleStartDay: z.number().int().min(1).max(28).nullable().optional().default(null),
  pendingBillingCycleEffectiveAt: z.string().nullable().optional().default(null),
  laptopSafetyPolicy: LaptopSafetyPolicySchema.optional().default(() => cloneLaptopSafetyPolicy()),
  copilotEnabled: z.boolean().optional().default(true),
  copilotDefaultModelId: z.string().nullable().optional().default(null),
  copilotSmallTaskModelId: z.string().nullable().optional().default('gemini-4-hydrogen'),
  claudeCodeEnabled: z.boolean().optional().default(false),
  claudeCodeDefaultModelId: z.string().nullable().optional().default(null),
  claudeCodeSmallTaskModelId: z.string().nullable().optional().default(null),
  claudeCodeOpusModelId: z.string().nullable().optional().default(null),
  claudeCodeSonnetModelId: z.string().nullable().optional().default(null),
  claudeCodeDisableNonessentialTraffic: z.boolean().optional().default(false),
  codexEnabled: z.boolean().optional().default(false),
  codexDefaultModelId: z.string().nullable().optional().default(null),
  codexReasoningEffort: CodexReasoningEffortSchema.nullable().optional().default(null),
  updatedBy: z.string().nullable().optional(),
  updatedAt: z.string(),
});

export const UpdateOpsSettingsInputSchema = z.object({
  modelArmorMode: ModelArmorModeSchema.optional(),
  modelArmorTemplateId: z
    .string()
    .trim()
    .min(1)
    .max(288)
    .refine(isValidModelArmorTemplateId, {
      message:
        'Model Armor template ID must be a valid short ID or full projects/<project>/locations/<location>/templates/<id> resource name.',
    })
    .optional(),
  modelArmorToolResultPiAction: ModelArmorToolResultPiActionSchema.optional(),
  failClosedOnRedisError: z.boolean().optional(),
  slackWebhookUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  teamsWebhookUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  alertEmailRecipients: z.array(z.string().trim().email()).max(50).optional(),
  defaultResetTimezone: z.string().trim().min(1).max(64).optional(),
  gatewayPublicHost: z.string().trim().min(1).max(256).optional(),
  controlPlaneHost: z.string().trim().min(1).max(256).optional(),
  promptAuditRetentionDays: z.number().int().min(1).max(3650).optional(),
  autoDowngradeEnabled: z.boolean().optional(),
  defaultDowngradeModelId: z
    .union([z.literal(''), z.null(), CanonicalModelIdSchema])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  defaultFallbackModelIds: FallbackModelIdsSchema.optional(),
  allowPhase1StaticKeys: z.boolean().optional(),
  allowManagedVaultApiKeys: z.boolean().optional(),
  allowPrivateVpcEndpoints: z.boolean().optional(),
  allowedPrivateEndpointHosts: AllowedPrivateEndpointHostsSchema.optional(),
  defaultUserMonthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  defaultUserDailyUsdLimit: z.number().min(0).max(100_000).nullable().optional(),
  seatBenchmarkUsdPerUser: z.number().min(0).max(1_000).optional(),
  seatPriceConfirmed: z.boolean().optional(),
  cacheTargetPct: z.number().int().min(10).max(95).optional(),
  runawayHourlyUsdThreshold: z.number().min(1).max(1_000).optional(),
  runawayHourlyReqThreshold: z.number().int().min(5).max(1_000).optional(),
  bqBillingExportTable: OptionalNullableBigQueryTableSchema.optional(),
  bqAgyVertexDirectTable: OptionalNullableBigQueryTableSchema.optional(),
  bqAgyVertexAuditTable: OptionalNullableBigQueryTableSchema.optional(),
  deploymentProfile: DeploymentProfileSchema.optional(),
  zeroExposureBrokerEnabled: z.boolean().optional(),
  brokerAccessTokenTtlSeconds: z.number().int().min(300).max(3600).optional(),
  brokerRefreshTokenTtlDays: z.number().int().min(1).max(90).optional(),
  maxDevicesPerUser: z.number().int().min(1).max(10).optional(),
  enforceAntigravityClientOnly: z.boolean().optional(),
  requireCitizenIdDedup: z.boolean().optional(),
  distIdeExtensionEnabled: z.boolean().optional(),
  distDesktopInstallerEnabled: z.boolean().optional(),
  distMdmKitsEnabled: z.boolean().optional(),
  distBrowserWorkspaceEnabled: z.boolean().optional(),
  distTerminalAgentEnabled: z.boolean().optional(),
  allowPipeToShellInstallers: z.boolean().optional(),
  primaryDistributionChannel: PrimaryDistributionChannelSchema.optional(),
  extensionPublisherId: ExtensionPublisherIdSchema.optional(),
  extensionMarketplaceUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  officialDownloadDomain: OptionalNullableSafeHttpsUrlSchema.optional(),
  hostedCloudIdeUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  displayCurrency: DisplayCurrencySchema.optional(),
  exchangeRateToUsd: z.number().positive().max(100_000).optional(),
  topupAutoApproveMaxUsd: z.number().min(0).max(500_000).nullable().optional(),
  topupBuAdminThresholdUsd: z.number().min(0).max(500_000).nullable().optional(),
  topupOrgAdminThresholdUsd: z.number().min(0).max(500_000).nullable().optional(),
  allowOrgAdminSelfApproval: z.boolean().optional(),
  minClientVersion: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .transform((val) => (val === '' ? null : val)),
    ])
    .refine(
      (val) => val === null || /^\d+\.\d+\.\d+$/.test(val),
      'Enter a version as major.minor.patch (for example, 1.5.1).',
    )
    .optional(),
  billingCycleStartDay: z.number().int().min(1).max(28).optional(),
  pendingBillingCycleStartDay: z.number().int().min(1).max(28).nullable().optional(),
  pendingBillingCycleEffectiveAt: OptionalNullableIsoDatetimeSchema.optional(),
  laptopSafetyPolicy: LaptopSafetyPolicySchema.nullable().optional(),
  copilotEnabled: z.boolean().optional(),
  copilotDefaultModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  copilotSmallTaskModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  claudeCodeEnabled: z.boolean().optional(),
  claudeCodeDefaultModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  claudeCodeSmallTaskModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  claudeCodeOpusModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  claudeCodeSonnetModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  claudeCodeDisableNonessentialTraffic: z.boolean().optional(),
  codexEnabled: z.boolean().optional(),
  codexDefaultModelId: z
    .union([
      z.null(),
      z
        .string()
        .trim()
        .max(128)
        .transform((val) => (val === '' ? null : val)),
    ])
    .optional(),
  codexReasoningEffort: CodexReasoningEffortSchema.nullable().optional(),
  expectedUpdatedAt: z.string().trim().max(64).optional(),
  updatedBy: z.string().trim().max(120).optional(),
});

export const UpdateOpsSettingsSchema = UpdateOpsSettingsInputSchema;

export const TestTelemetrySourceInputSchema = z.object({
  source: ConcreteTelemetrySourceIdSchema,
  tableFqn: OptionalNullableBigQueryTableSchema.optional(),
});

export const TestWebhookInputSchema = z.object({
  channel: z.enum(['slack', 'teams']),
  webhookUrl: OptionalNullableUrlSchema.optional(),
});

export const RevokePhase1KeysInputSchema = z.object({
  disablePhase1: z.boolean().default(true),
  reason: z.string().trim().min(2).max(200).default('phase1_static_keys_closed_for_production'),
});

export const WorkstationOsSchema = z.enum(['macos', 'linux', 'windows']);

export const MtlsMdmQuerySchema = z.object({
  os: WorkstationOsSchema.default('macos'),
  certPath: z.string().trim().max(260).optional(),
  keyPath: z.string().trim().max(260).optional(),
  caCertPath: z.string().trim().max(260).optional(),
});

// ---------------------------------------------------------------------------
// (e) Top-Up Workflow Schemas
// ---------------------------------------------------------------------------

export const TopUpRequestSchema = z.object({
  requestId: z.string().min(1),
  requesterUserId: z.string().min(1).nullable(),
  submittedByUserId: z.string().min(1).nullable().optional(),
  requesterEmail: z.string().email(),
  requesterName: z.string(),
  scopeType: TopUpScopeTypeSchema,
  scopeId: z.string().min(1),
  scopeName: z.string(),
  requestedUsd: z.number().positive(),
  approvedUsd: z.number().positive().nullable().optional(),
  durationDays: z.number().int().min(1).max(31),
  targetPeriod: TopUpTargetPeriodSchema.optional(),
  justification: z.string(),
  status: TopUpStatusSchema,
  approverEmail: z.string().nullable(),
  approverName: z.string().nullable().optional(),
  decisionNote: z.string().nullable(),
  decidedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  expiryWarningSentAt: z.string().nullable().optional(),
  requesterCount: z.number().int().min(1).optional(),
  supporterUserIds: z.array(z.string()).optional(),
  escalationStage: z.number().int().min(0).optional(),
  lastEscalatedAt: z.string().nullable().optional(),
  canDecide: z.boolean().optional(),
  canWithdraw: z.boolean().optional(),
  selfAdminOverride: z.boolean().optional(),
  createdAt: z.string(),
});

export const CreateTopUpInputSchema = z
  .object({
    requesterUserId: z.string().trim().min(1).optional(),
    scopeType: TopUpScopeTypeSchema,
    scopeId: z.string().trim().min(1),
    requestedUsd: z.number().positive().max(100_000),
    durationDays: z.number().int().min(1).max(31).optional(),
    targetPeriod: TopUpTargetPeriodSchema.optional(),
    justification: z.string().trim().min(5).max(500),
  })
  .transform((val) => ({
    ...val,
    durationDays: val.durationDays ?? (val.scopeType === 'user' ? 1 : 7),
  }));

export const DecideTopUpInputSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    approvedUsd: z.number().min(0.01).max(500_000).optional(),
    newMonthlyCeilingUsd: z.number().finite().min(0).max(500_000).nullable().optional(),
    monthlyCeilingIncreaseUsd: z.number().finite().min(0).max(500_000).nullable().optional(),
    approverEmail: z.string().trim().email().optional(),
    decisionNote: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.approvedUsd === undefined || v.decision === 'approved', {
    message: 'An amount can only be given when approving',
    path: ['approvedUsd'],
  })
  .refine(
    (v) =>
      v.newMonthlyCeilingUsd === undefined ||
      v.newMonthlyCeilingUsd === null ||
      v.decision === 'approved',
    {
      message: 'A monthly ceiling can only be raised when approving',
      path: ['newMonthlyCeilingUsd'],
    },
  )
  .refine(
    (v) =>
      v.monthlyCeilingIncreaseUsd === undefined ||
      v.monthlyCeilingIncreaseUsd === null ||
      v.decision === 'approved',
    {
      message: 'A monthly ceiling increase can only be given when approving',
      path: ['monthlyCeilingIncreaseUsd'],
    },
  )
  .refine(
    (v) =>
      !(
        v.newMonthlyCeilingUsd !== undefined &&
        v.newMonthlyCeilingUsd !== null &&
        v.monthlyCeilingIncreaseUsd !== undefined &&
        v.monthlyCeilingIncreaseUsd !== null
      ),
    {
      message: 'Provide either newMonthlyCeilingUsd or monthlyCeilingIncreaseUsd, not both',
      path: ['newMonthlyCeilingUsd'],
    },
  );

export const EmergencyTopUpInputSchema = z
  .object({
    scopeType: ScopeTypeSchema,
    scopeId: z.string().trim().min(1),
    amountUsd: z.number().positive().max(500_000),
    durationDays: z.number().int().min(1).max(31).optional(),
    targetPeriod: TopUpTargetPeriodSchema.optional(),
    reason: z.string().trim().min(3).max(500).default('Emergency Ops budget top-up'),
    operatorEmail: z.string().trim().email().optional(),
  })
  .transform((val) => ({
    ...val,
    durationDays: val.durationDays ?? (val.scopeType === 'user' ? 1 : 7),
  }));

// ---------------------------------------------------------------------------
// (f) Identity & Access Schemas
// ---------------------------------------------------------------------------

const OptionalSafeHttpsIssuerUrlSchema = z.union([
  z.literal(''),
  z
    .string()
    .trim()
    .url()
    .refine(
      isSafeHttpsIssuerUrl,
      'Issuer URL must be an https:// URL targeting a non-private, non-metadata host',
    ),
]);

const OptionalNullableTeamIdSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(1).max(64)])
  .transform((val) => (val === '' ? null : val));

export const DiscoveredIdpGroupSchema = z.object({
  groupId: z.string().min(1),
  displayName: z.string().min(1),
  resourceName: z.string().optional(),
  memberCount: z.number().int().min(0).optional(),
  provider: IdpProviderSchema,
});

export const IdpConfigSchema = z.object({
  activeProvider: IdpProviderSchema,
  entraTenantId: z.string(),
  entraClientId: z.string(),
  entraIssuerUrl: z.string(),
  gcpClientId: z.string(),
  gcpDomain: z.string(),
  gcpCustomerId: z.string().default(''),
  oidcIssuerUrl: z.string().default(''),
  oidcClientId: z.string().default(''),
  oidcGroupsClaim: z.string().default('groups'),
  oidcScopes: z.string().optional().default(''),
  oidcAcrValues: z.string().optional().default(''),
  oidcCitizenIdClaim: z.string().optional().default(''),
  samlEntityId: z.string().nullable().optional().default(null),
  samlSsoUrl: z.string().nullable().optional().default(null),
  samlCertificatePem: z.string().nullable().optional().default(null),
  samlCertPem: z.string().nullable().optional(),
  samlMetadataUrl: z.string().nullable().optional().default(null),
  samlAllowIdpInitiated: z.boolean().optional().default(false),
  unmappedUserPolicy: UnmappedUserPolicySchema.default('deny'),
  roleManagementMode: IdpRoleManagementModeSchema.optional().default('platform_managed'),
  defaultTeamId: z.string().nullable().default(null),
  allowLocalSelfRegistration: z.boolean().default(false),
  bootstrapAdminRetired: z.boolean().default(false),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional().default(false),
  requireAdminMfa: z.boolean().optional().default(false),
  syncIntervalMinutes: z.number().int().min(1).max(1440),
  lastSyncAt: z.string().nullable(),
  lastVerifiedSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoEmail: z.string().nullable().optional().default(null),
  lastSyncMode: z.string().nullable().optional().default(null),
  lastSyncGroupsDiscovered: z.number().int().min(0).nullable().optional().default(null),
  lastOffboardSkippedReason: z.string().nullable().optional().default(null),
  lastSyncFailedAt: z.string().nullable().optional().default(null),
  lastSyncError: z.string().nullable().optional().default(null),
  lastLiveTestAt: z.string().nullable().optional().default(null),
  lastLiveTestStatus: IdpLiveTestStatusSchema.nullable().optional().default(null),
  lastLiveTestSummary: z.string().nullable().optional().default(null),
  accountLinkingPolicy: AccountLinkingPolicySchema.optional().default('verified_email'),
  multiIdpConflictPolicy: MultiIdpConflictPolicySchema.optional().default('source_priority'),
  crossSourceOffboardPolicy: CrossSourceOffboardPolicySchema.optional().default('primary_authoritative'),
  autoOffboardEnabled: z.boolean(),
  updatedAt: z.string(),
});

export const UpdateIdpConfigInputSchema = z.object({
  activeProvider: IdpProviderSchema.optional(),
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  allowLocalSelfRegistration: z.boolean().optional(),
  bootstrapAdminRetired: z.boolean().optional(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  lastLiveTestAt: OptionalNullableIsoDatetimeSchema.optional(),
  lastLiveTestStatus: IdpLiveTestStatusSchema.nullable().optional(),
  lastLiveTestSummary: z.string().trim().max(500).nullable().optional(),
  accountLinkingPolicy: AccountLinkingPolicySchema.optional(),
  multiIdpConflictPolicy: MultiIdpConflictPolicySchema.optional(),
  crossSourceOffboardPolicy: CrossSourceOffboardPolicySchema.optional(),
  autoOffboardEnabled: z.boolean().optional(),
});

export const UpdateMultiIdpPoliciesInputSchema = z.object({
  accountLinkingPolicy: AccountLinkingPolicySchema.optional(),
  multiIdpConflictPolicy: MultiIdpConflictPolicySchema.optional(),
  crossSourceOffboardPolicy: CrossSourceOffboardPolicySchema.optional(),
});

export const IdpSourceConfigSchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  enabled: z.boolean(),
  isPrimary: z.boolean(),
  priority: z.number().int().min(1).max(1000),
  allowedDomains: z.array(z.string()).default([]),
  entraTenantId: z.string().default(''),
  entraClientId: z.string().default(''),
  entraIssuerUrl: z.string().default(''),
  gcpClientId: z.string().default(''),
  gcpDomain: z.string().default(''),
  gcpCustomerId: z.string().default(''),
  oidcIssuerUrl: z.string().default(''),
  oidcClientId: z.string().default(''),
  oidcGroupsClaim: z.string().default('groups'),
  oidcScopes: z.string().default(''),
  oidcAcrValues: z.string().default(''),
  oidcCitizenIdClaim: z.string().default(''),
  samlEntityId: z.string().nullable().optional().default(null),
  samlSsoUrl: z.string().nullable().optional().default(null),
  samlCertificatePem: z.string().nullable().optional().default(null),
  samlCertPem: z.string().nullable().optional(),
  samlMetadataUrl: z.string().nullable().optional().default(null),
  samlAllowIdpInitiated: z.boolean().optional().default(false),
  clientSecretRef: z.string().nullable().optional().default(null),
  scimEnabled: z.boolean().optional().default(false),
  scimTokenConfigured: z.boolean().optional().default(false),
  allowLocalSelfRegistration: z.boolean().default(false),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional().default(false),
  requireAdminMfa: z.boolean().optional().default(false),
  unmappedUserPolicy: UnmappedUserPolicySchema.default('deny'),
  roleManagementMode: IdpRoleManagementModeSchema.optional().default('platform_managed'),
  defaultTeamId: z.string().nullable().default(null),
  syncIntervalMinutes: z.number().int().min(1).max(1440).default(15),
  autoOffboardEnabled: z.boolean().default(false),
  lastVerifiedSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoEmail: z.string().nullable().optional().default(null),
  lastLiveTestAt: z.string().nullable().default(null),
  lastLiveTestStatus: IdpLiveTestStatusSchema.nullable().default(null),
  lastLiveTestSummary: z.string().nullable().default(null),
  lastSyncAt: z.string().nullable().default(null),
  lastSyncMode: z.string().nullable().default(null),
  lastSyncGroupsDiscovered: z.number().int().min(0).nullable().default(null),
  lastOffboardSkippedReason: z.string().nullable().default(null),
  lastSyncFailedAt: z.string().nullable().optional().default(null),
  lastSyncError: z.string().nullable().optional().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const IdpSourceSchema = IdpSourceConfigSchema;

export const CreateIdpSourceInputSchema = z.object({
  sourceId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(120),
  provider: IdpProviderSchema,
  enabled: z.boolean().default(true),
  isPrimary: z.boolean().default(false),
  priority: z.number().int().min(1).max(1000).default(100),
  allowedDomains: z
    .array(NormalizedDomainSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .default([]),
  entraTenantId: z.string().trim().max(128).default(''),
  entraClientId: z.string().trim().max(128).default(''),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.default(''),
  gcpClientId: z.string().trim().max(256).default(''),
  gcpDomain: z.string().trim().max(128).default(''),
  gcpCustomerId: z.string().trim().max(64).default(''),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.default(''),
  oidcClientId: z.string().trim().max(256).default(''),
  oidcGroupsClaim: z.string().trim().min(1).max(64).default('groups'),
  oidcScopes: z.string().trim().max(512).default(''),
  oidcAcrValues: z.string().trim().max(256).default(''),
  oidcCitizenIdClaim: z.string().trim().max(64).default(''),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional().default(null),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
  samlAllowIdpInitiated: z.boolean().optional().default(false),
  clientSecretRef: OptionalNullableClientSecretRefSchema.optional().default(null),
  scimEnabled: z.boolean().optional().default(false),
  allowLocalSelfRegistration: z.boolean().default(false),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.default('deny'),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional().default(null),
  syncIntervalMinutes: z.number().int().min(5).max(1440).default(15),
  autoOffboardEnabled: z.boolean().default(false),
});

export const UpdateIdpSourceInputSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  provider: IdpProviderSchema.optional(),
  enabled: z.boolean().optional(),
  isPrimary: z.boolean().optional(),
  priority: z.number().int().min(1).max(1000).optional(),
  allowedDomains: z
    .array(NormalizedDomainSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  clientSecretRef: OptionalNullableClientSecretRefSchema.optional(),
  scimEnabled: z.boolean().optional(),
  allowLocalSelfRegistration: z.boolean().optional(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  autoOffboardEnabled: z.boolean().optional(),
  lastVerifiedSsoAt: OptionalNullableIsoDatetimeSchema.optional(),
  lastVerifiedAdminSsoAt: OptionalNullableIsoDatetimeSchema.optional(),
  lastVerifiedAdminSsoEmail: OptionalNullableEmailSchema.optional(),
  lastLiveTestAt: OptionalNullableIsoDatetimeSchema.optional(),
  lastLiveTestStatus: IdpLiveTestStatusSchema.nullable().optional(),
  lastLiveTestSummary: z.string().trim().max(500).nullable().optional(),
});

export const UserIdentityLinkSchema = z.object({
  identityId: z.string().min(1),
  userId: z.string().min(1),
  sourceId: z.string().nullable(),
  sourceName: z.string().nullable().optional(),
  idpProvider: IdpProviderSchema,
  idpSubject: z.string().min(1),
  externalEmail: z.string().email(),
  emailVerified: z.boolean(),
  isAuthoritative: z.boolean(),
  status: UserIdentityLinkStatusSchema,
  lastGroups: z.array(z.string()),
  lastSeenAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const ResolveIdentityConflictInputSchema = z.object({
  authoritativeSourceId: z.string().trim().min(1).max(64),
  roleOverride: UserRoleSchema.optional(),
  teamIdOverride: z
    .union([z.literal(''), z.string().trim().min(1).max(64)])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  note: z.string().trim().max(500).optional(),
});

export const IdpSyncPlannedActionSchema = z.object({
  email: z.string(),
  action: IdpSyncPlannedActionTypeSchema,
  fromTeam: z.string().nullable(),
  toTeam: z.string().nullable(),
  fromRole: UserRoleSchema.nullable(),
  toRole: UserRoleSchema.nullable(),
  reason: z.string(),
  sourceId: z.string().nullable().optional(),
  sourceName: z.string().nullable().optional(),
  matchedRuleCount: z.number().int().min(0).optional(),
  hasAmbiguousTie: z.boolean().optional(),
  secondaryTeamIds: z.array(z.string().min(1)).optional(),
});

export const IdpSyncPerSourceResultSchema = z.object({
  sourceId: z.string().min(1),
  sourceName: z.string().min(1),
  provider: IdpProviderSchema,
  syncMode: IdpSyncModeSchema,
  groupsDiscovered: z.number().int().min(0),
  usersCreated: z.number().int().min(0),
  usersUpdated: z.number().int().min(0),
  usersOffboarded: z.number().int().min(0),
  identitiesLinked: z.number().int().min(0),
  secondaryIdentitiesUnlinked: z.number().int().min(0),
  conflictsFlagged: z.number().int().min(0),
  multiGroupMatches: z.number().int().min(0).optional(),
  priorityTieWarnings: z.number().int().min(0).optional(),
  warning: z.string().nullable(),
});

export const IdpSyncResultSchema = z.object({
  provider: IdpProviderSchema,
  syncMode: IdpSyncModeSchema,
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  syncedAt: z.string(),
  groupsDiscovered: z.number().int().min(0),
  usersChecked: z.number().int().min(0),
  usersCreated: z.number().int().min(0),
  usersUpdated: z.number().int().min(0),
  usersOffboarded: z.number().int().min(0),
  keysRevoked: z.number().int().min(0),
  warning: z.string().nullable(),
  actionRequired: z.string().nullable(),
  dryRun: z.boolean().optional(),
  truncated: z.boolean().optional(),
  offboardSkippedReason: z.string().nullable().optional(),
  plannedCreates: z.number().int().min(0).optional(),
  plannedUpdates: z.number().int().min(0).optional(),
  plannedOffboards: z.number().int().min(0).optional(),
  sourceId: z.string().nullable().optional(),
  sourceName: z.string().nullable().optional(),
  identitiesLinked: z.number().int().min(0).optional(),
  secondaryIdentitiesUnlinked: z.number().int().min(0).optional(),
  conflictsFlagged: z.number().int().min(0).optional(),
  multiGroupMatches: z.number().int().min(0).optional(),
  priorityTieWarnings: z.number().int().min(0).optional(),
  perSourceResults: z.array(IdpSyncPerSourceResultSchema).optional(),
  plannedActions: z.array(IdpSyncPlannedActionSchema).optional(),
});

export const IdpGroupMappingSchema = z.object({
  mappingId: z.string().min(1),
  sourceId: z.string().nullable().optional(),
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
  sourceId: OptionalNullableSourceIdSchema.optional(),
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
  sourceId: OptionalNullableSourceIdSchema.optional(),
  idpGroupName: z.string().trim().min(2).max(150).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1).optional(),
  assignedRole: UserRoleSchema.optional(),
  priority: z.number().int().min(1).max(1000).optional(),
});

export const StagedIdpGroupMappingInputSchema = z.object({
  mappingId: z.string().trim().min(1).max(128).optional(),
  sourceId: OptionalNullableSourceIdSchema.optional(),
  idpProvider: IdpProviderSchema.optional(),
  idpGroupId: z.string().trim().min(1).max(200),
  idpGroupName: z.string().trim().max(150).optional(),
  orgId: z.string().trim().min(1).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1),
  assignedRole: UserRoleSchema.default('developer'),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const IdpLiveTestCheckSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  severity: IdpLiveTestSeveritySchema,
  status: IdpLiveTestCheckStatusSchema,
  latencyMs: z.number().min(0).optional(),
  detail: z.string(),
  remediation: z.string().nullable().optional(),
  metadata: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional(),
});

export const IdpTestUserResolutionPreviewSchema = z.object({
  email: z.string(),
  matchedGroups: z.array(z.string()),
  resolvedMappingId: z.string().nullable(),
  resolvedBuName: z.string().nullable(),
  resolvedTeamName: z.string().nullable(),
  resolvedRole: UserRoleSchema.nullable(),
  outcome: z.enum(['mapped', 'jit_default_team', 'denied']),
  reason: z.string(),
  matchedRuleCount: z.number().int().min(0).optional(),
  hasAmbiguousTie: z.boolean().optional(),
  secondaryTeamIds: z.array(z.string().min(1)).optional(),
});

export const OnboardingTestIdpResponseSchema = z.object({
  ok: z.boolean(),
  provider: IdpProviderSchema,
  sourceId: z.string().nullable().optional(),
  issuer: z.string().optional(),
  jwksUri: z.string().optional(),
  message: z.string(),
  discoveredGroups: z.array(DiscoveredIdpGroupSchema).optional(),
  directorySyncMode: IdpSyncModeSchema.optional(),
  directorySyncMessage: z.string().optional(),
  controlPlaneServiceAccountEmail: z.string().nullable().optional(),
  overallStatus: IdpLiveTestStatusSchema.optional(),
  canApply: z.boolean().optional(),
  testedAt: z.string().optional(),
  totalLatencyMs: z.number().min(0).optional(),
  checks: z.array(IdpLiveTestCheckSchema).optional(),
  userPreview: IdpTestUserResolutionPreviewSchema.nullable().optional(),
});

export const IdpLiveTestResponseSchema = OnboardingTestIdpResponseSchema.extend({
  overallStatus: IdpLiveTestStatusSchema,
  canApply: z.boolean(),
  testedAt: z.string(),
  totalLatencyMs: z.number().min(0),
  checks: z.array(IdpLiveTestCheckSchema),
  userPreview: IdpTestUserResolutionPreviewSchema.nullable(),
});

export const IdpSourceStatusItemSchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  enabled: z.boolean(),
  isPrimary: z.boolean(),
  priority: z.number().int().min(1).max(1000),
  allowedDomains: z.array(z.string()),
  tenantOrDomain: z.string(),
  overallStatus: IdpOverallStatusSchema,
  statusHeadline: z.string(),
  remediation: z.string().nullable(),
  mappedGroupsCount: z.number().int().min(0),
  linkedUsersCount: z.number().int().min(0),
  lastLiveTestAt: z.string().nullable(),
  lastLiveTestStatus: IdpLiveTestStatusSchema.nullable(),
  lastLiveTestSummary: z.string().nullable(),
  lastVerifiedSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoAt: z.string().nullable().optional().default(null),
  lastVerifiedAdminSsoEmail: z.string().nullable().optional().default(null),
  lastSyncAt: z.string().nullable(),
  lastSyncMode: z.string().nullable(),
  lastSyncGroupsDiscovered: z.number().int().min(0).nullable(),
  lastOffboardSkippedReason: z.string().nullable(),
  lastSyncFailedAt: z.string().nullable().optional().default(null),
  lastSyncError: z.string().nullable().optional().default(null),
  autoOffboardEnabled: z.boolean(),
  syncIntervalMinutes: z.number().int().min(1).max(1440),
  unmappedUserPolicy: UnmappedUserPolicySchema,
  scimEnabled: z.boolean().optional(),
  scimTokenConfigured: z.boolean().optional(),
});

export const IdpStatusSummarySchema = z.object({
  overallStatus: IdpOverallStatusSchema,
  statusHeadline: z.string(),
  statusDetail: z.string(),
  remediation: z.string().nullable(),
  authMode: AuthModeSchema,
  authPosture: AuthPostureModeSchema.optional(),
  deploymentProfile: DeploymentProfileSchema,
  activeProvider: IdpProviderSchema,
  primarySourceId: z.string().nullable(),
  tenantOrDomain: z.string(),
  ssoReady: z.boolean(),
  adminSsoVerified: z.boolean(),
  lastVerifiedAdminSsoAt: z.string().nullable(),
  lastVerifiedAdminSsoEmail: z.string().nullable(),
  bootstrapAdminRetired: z.boolean(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  oidcRedirectUri: z.string(),
  controlPlaneServiceAccountEmail: z.string().nullable(),
  sources: z.array(IdpSourceStatusItemSchema),
  enabledSourceCount: z.number().int().min(0),
  multiIdpPolicies: z.object({
    accountLinkingPolicy: AccountLinkingPolicySchema,
    multiIdpConflictPolicy: MultiIdpConflictPolicySchema,
    crossSourceOffboardPolicy: CrossSourceOffboardPolicySchema,
  }),
  directorySync: z.object({
    mode: z.string().nullable(),
    lastSyncAt: z.string().nullable(),
    groupsDiscovered: z.number().int().min(0),
    mappedGroupsCount: z.number().int().min(0),
    activeUsersCount: z.number().int().min(0),
    offboardedUsersCount: z.number().int().min(0),
    multiSourceUsersCount: z.number().int().min(0),
    identityConflictCount: z.number().int().min(0),
    autoOffboardEnabled: z.boolean(),
    syncIntervalMinutes: z.number().int().min(1).max(1440),
    lastOffboardSkippedReason: z.string().nullable(),
    lastSyncFailedAt: z.string().nullable().optional().default(null),
    lastSyncError: z.string().nullable().optional().default(null),
  }),
  lastLiveTest: z.object({
    testedAt: z.string().nullable(),
    status: IdpLiveTestStatusSchema.nullable(),
    summary: z.string().nullable(),
  }),
  partnerFederation: z.object({
    totalCount: z.number().int().min(0),
    enabledCount: z.number().int().min(0),
  }),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  autoOffboardEnabled: z.boolean().optional(),
  syncIntervalMinutes: z.number().int().min(1).max(1440).optional(),
  nextScheduledSyncAt: z.string().nullable().optional(),
  offboardedByIdpCount: z.number().int().min(0).optional(),
});

export const IdpTestConnectionInputSchema = z.object({
  sourceId: OptionalNullableSourceIdSchema.optional(),
  provider: IdpProviderSchema.optional(),
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  clientSecretRef: OptionalNullableClientSecretRefSchema.optional(),
  scimEnabled: z.boolean().optional(),
  allowLocalSelfRegistration: z.boolean().optional(),
  autoOffboardEnabled: z.boolean().optional(),
  syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  allowedDomains: z
    .array(NormalizedDomainSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  stagedMappings: z.array(StagedIdpGroupMappingInputSchema).max(200).optional(),
  testUserEmail: z
    .union([
      z.literal(''),
      z.null(),
      z
        .string()
        .trim()
        .email()
        .transform((v) => v.toLowerCase()),
    ])
    .transform((v) => (v === '' || v === null ? undefined : v))
    .optional(),
  sampleGroups: z
    .array(z.string().trim().max(200))
    .max(200)
    .transform((arr) => arr.filter((g) => g.length > 0))
    .optional(),
  persistStatus: z.boolean().optional(),
});

export const IdpLiveTestInputSchema = IdpTestConnectionInputSchema;

export const IdpSyncCandidateConfigSchema = UpdateIdpConfigInputSchema.extend({
  provider: IdpProviderSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  isPrimary: z.boolean().optional(),
  priority: z.number().int().min(1).max(1000).optional(),
  allowedDomains: z
    .array(NormalizedDomainSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
});

export const IdpSyncCandidateBodySchema = z.object({
  dryRun: z.boolean().optional(),
  forceOffboard: z.boolean().optional(),
  sourceId: OptionalNullableSourceIdSchema.optional(),
  candidateConfig: IdpSyncCandidateConfigSchema.optional(),
  candidateMappings: z.array(StagedIdpGroupMappingInputSchema).max(200).optional(),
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

export const PortalWhoAmIResponseSchema = z.object({
  authenticated: z.boolean(),
  authSource: PortalAuthSourceSchema,
  authMethod: AuthMethodSchema.optional(),
  email: z.string().email().nullable(),
  user: UserSchema.nullable(),
  defaultTeamId: z.string().nullable(),
  onboardingCompleted: z.boolean().default(true),
  canSelfEnroll: z.boolean().default(false),
});

export const WhoAmIResponseSchema = PortalWhoAmIResponseSchema;

export const SelfEnrollInputSchema = z.object({
  email: z
    .union([
      z.literal(''),
      z
        .string()
        .trim()
        .email()
        .transform((v) => v.toLowerCase()),
    ])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  displayName: z
    .union([z.literal(''), z.string().trim().min(2).max(120)])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  teamId: z
    .union([z.literal(''), z.string().trim().min(1).max(64)])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
});

export const SelfEnrollResponseSchema = z.object({
  user: UserSchema,
  policy: BudgetPolicySchema.nullable(),
  created: z.boolean(),
});

export const RevokeUserInputSchema = z.object({
  reason: z.string().trim().min(2).max(250).default('admin_manual_revocation'),
  offboard: z.boolean().default(true),
});

export const RevokeUserResponseSchema = z.object({
  userId: z.string().min(1),
  email: z.string().min(1),
  status: UserStatusSchema,
  revokedKeysCount: z.number().int().min(0),
  revokedDevicesCount: z.number().int().min(0).optional(),
  revokedAdminTokensCount: z.number().int().min(0).optional(),
  canceledTopupRequestsCount: z.number().int().min(0).optional(),
  offboardedAt: z.string().nullable().optional(),
  revokedAt: z.string(),
  reason: z.string(),
});

// ---------------------------------------------------------------------------
// (g) Observability, Overview Stats & Live Gateway Simulation Schemas
// ---------------------------------------------------------------------------

export const FinOpsWorkflowTypeSchema = z.enum([
  'interactive_ide',
  'ci_agent',
  'background_subagent',
  'api',
]);

export const WorkflowTypeSchema = FinOpsWorkflowTypeSchema;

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
  repoSlug: z.string().nullable().optional(),
  projectTag: z.string().nullable().optional(),
  workflowType: FinOpsWorkflowTypeSchema.nullable().optional(),
  conversationId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  hasFallbackPricing: z.boolean().optional(),
});

export const SocTriageStatusSchema = z.enum([
  'open',
  'investigating',
  'resolved',
  'false_positive',
]);

export const SocCaseTriageSchema = z.object({
  auditId: z.string().min(1),
  triageStatus: SocTriageStatusSchema,
  assigneeEmail: z.string().nullable(),
  resolutionNote: z.string().nullable(),
  ticketUrl: z.string().nullable(),
  updatedBy: z.string(),
  updatedAt: z.string(),
});

export const UpsertSocCaseTriageInputSchema = z.object({
  triageStatus: SocTriageStatusSchema,
  assigneeEmail: OptionalNullableEmailSchema.optional(),
  resolutionNote: z
    .union([z.literal(''), z.null(), z.string().trim().max(2000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  ticketUrl: OptionalNullableUrlSchema.optional(),
  updatedBy: z.string().trim().max(120).optional(),
});

export const UpsertSocTriageSchema = UpsertSocCaseTriageInputSchema;

export const FinOpsAnomalyTypeSchema = z.enum(['daily_spike', 'hourly_runaway']);

export const FinOpsAnomalySeveritySchema = z.enum(['warning', 'critical']);

export const FinOpsAnomalyStatusSchema = z.enum([
  'open',
  'acked',
  'resolved',
  'false_positive',
]);

export const FinOpsAnomalySchema = z.object({
  anomalyId: z.string().min(1),
  scopeType: ScopeTypeSchema,
  scopeId: z.string().min(1),
  scopeName: z.string(),
  anomalyType: FinOpsAnomalyTypeSchema,
  severity: FinOpsAnomalySeveritySchema,
  observedUsd: z.number().min(0),
  baselineUsd: z.number().min(0),
  zScore: z.number(),
  status: FinOpsAnomalyStatusSchema,
  detailJson: z.string().nullable(),
  detectedAt: z.string(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string(),
});

export const UpdateFinOpsAnomalyStatusInputSchema = z.object({
  status: FinOpsAnomalyStatusSchema,
  updatedBy: z.string().trim().max(120).optional(),
});

export const UpdateFinOpsAnomalyStatusSchema = UpdateFinOpsAnomalyStatusInputSchema;

export const FinOpsAnomaliesQuerySchema = z.object({
  status: FinOpsAnomalyStatusSchema.optional(),
  severity: FinOpsAnomalySeveritySchema.optional(),
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().max(128).optional(),
  anomalyType: FinOpsAnomalyTypeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const ServiceAccountStatusSchema = z.enum(['active', 'revoked']);

export const ServiceAccountSchema = z.object({
  saId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable(),
  ownerUserId: z.string().nullable(),
  orgId: z.string().min(1),
  buId: z.string().min(1),
  teamId: z.string().min(1),
  wifIssuer: z.string().min(1),
  wifSubjectPattern: z.string().min(1),
  wifAudience: z.string().max(256).nullable().optional(),
  allowedCidrs: z.array(z.string()),
  allowedModelIds: z.array(z.string()).nullable(),
  monthlyUsdLimit: z.number().min(0),
  status: ServiceAccountStatusSchema,
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreateServiceAccountInputSchema = z.object({
  saId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(120),
  description: z
    .union([z.literal(''), z.null(), z.string().trim().max(500)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  ownerUserId: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  orgId: z.string().trim().min(1).max(128),
  buId: z.string().trim().min(1).max(128),
  teamId: z.string().trim().min(1).max(128),
  wifIssuer: z
    .string()
    .trim()
    .url('WIF issuer must be a valid https:// URL')
    .refine(
      isSafeHttpsIssuerUrl,
      'WIF issuer must be an https:// URL targeting a non-private, non-metadata host',
    ),
  wifSubjectPattern: z.string().trim().min(1).max(512),
  wifAudience: OptionalNullableWifAudienceSchema.optional(),
  allowedCidrs: z
    .array(CidrEntrySchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional()
    .default([]),
  allowedModelIds: z
    .array(SlugIdSchema)
    .max(64)
    .transform((arr) => Array.from(new Set(arr)))
    .nullable()
    .optional(),
  monthlyUsdLimit: z.number().min(0).max(5_000_000),
  expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
});

export const CreateServiceAccountSchema = CreateServiceAccountInputSchema;

export const UpdateServiceAccountInputSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  description: z
    .union([z.literal(''), z.null(), z.string().trim().max(500)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  ownerUserId: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  buId: z.string().trim().min(1).max(128).optional(),
  teamId: z.string().trim().min(1).max(128).optional(),
  wifIssuer: z
    .string()
    .trim()
    .url('WIF issuer must be a valid https:// URL')
    .refine(
      isSafeHttpsIssuerUrl,
      'WIF issuer must be an https:// URL targeting a non-private, non-metadata host',
    )
    .optional(),
  wifSubjectPattern: z.string().trim().min(1).max(512).optional(),
  wifAudience: OptionalNullableWifAudienceSchema.optional(),
  allowedCidrs: z
    .array(CidrEntrySchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
  allowedModelIds: z
    .array(SlugIdSchema)
    .max(64)
    .transform((arr) => Array.from(new Set(arr)))
    .nullable()
    .optional(),
  monthlyUsdLimit: z.number().min(0).max(5_000_000).optional(),
  status: ServiceAccountStatusSchema.optional(),
  expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
});

export const UpdateServiceAccountSchema = UpdateServiceAccountInputSchema;

export const AdminAuditEventSchema = z.object({
  auditId: z.string(),
  eventTs: z.string(),
  actorEmail: z.string(),
  actorRole: z.string(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  summary: z.string(),
  beforeJson: z.string().nullable().optional(),
  afterJson: z.string().nullable().optional(),
  clientIp: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
  authSource: z.string().nullable().optional(),
  requestId: z.string().nullable().optional(),
  buId: z.string().nullable().optional(),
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
  triage: SocCaseTriageSchema.nullable().optional(),
  isTest: z.boolean().optional(),
  isEval: z.boolean().optional(),
  testActorEmail: z.string().nullable().optional(),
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
  digestSentAt: z.string().nullable().optional(),
});

export const AlertChannelDeliveryStatusSchema = z.enum(['sent', 'failed']);

export const AlertChannelDeliveryEntrySchema = z.object({
  status: AlertChannelDeliveryStatusSchema,
  updatedAt: z.string(),
  error: z.string().optional(),
});

export const AlertChannelDeliveryMapSchema = z.record(
  z.string(),
  AlertChannelDeliveryEntrySchema,
);

export const AlertChannelHealthSummarySchema = z.object({
  channel: z.string(),
  lastStatus: AlertChannelDeliveryStatusSchema,
  lastSuccessAt: z.string().nullable(),
  lastFailureAt: z.string().nullable(),
  lastError: z.string().nullable(),
  recentFailureCount: z.number().int().min(0),
  recentSuccessCount: z.number().int().min(0),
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
  hasFallbackPricing: z.boolean().optional(),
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

export const GatewaySimulateDeclaredToolSchema = z.object({
  name: z.string().trim().min(1).max(128),
  mcpServer: z
    .string()
    .trim()
    .max(128)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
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
  maxOutputTokens: z.number().int().min(1).max(256_000).optional(),
  declaredTools: z.array(GatewaySimulateDeclaredToolSchema).max(64).optional(),
  clientSurface: z.string().trim().max(64).default('simulator'),
  stream: z.boolean().default(true),
});

export const GatewaySimulateResultSchema = z.object({
  executionMode: ExecutionModeSchema.optional(),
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

export const ModelLiveTestInputSchema = z.object({
  prompt: z.string().trim().min(1).max(4_000).optional(),
  maxOutputTokens: z.number().int().min(1).max(8_192).optional(),
});

export const ModelLiveTestResponseSchema = z.object({
  ok: z.boolean(),
  executionMode: ExecutionModeSchema,
  modelId: z.string(),
  requestedModel: z.string(),
  servedModel: z.string(),
  responseText: z.string(),
  latencyMs: z.number().int().min(0),
  httpStatus: z.number().int(),
  budgetAction: BudgetDecisionSchema,
  modelArmorVerdict: ModelArmorVerdictSchema,
  detectedFindings: z.array(z.string()),
  usage: z.object({
    inputTokens: z.number().int().min(0),
    cachedInputTokens: z.number().int().min(0),
    outputTokens: z.number().int().min(0),
    thinkingTokens: z.number().int().min(0),
    costMicroUsd: z.number().int().min(0),
    estimatedUsd: z.number().min(0),
    cacheSavingsUsd: z.number().min(0),
  }),
  error: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  remediation: z.string().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Query String Filter Schemas (for Control Plane REST Routes)
// ---------------------------------------------------------------------------

export const FinOpsStatusClassSchema = z.enum(['2xx', '400', '403', '429', '5xx', 'errors']);

export const FinOpsLogsQuerySchema = z.object({
  buId: z.string().trim().optional(),
  teamId: z.string().trim().optional(),
  userId: z.string().trim().optional(),
  provider: ModelProviderFilterSchema.optional(),
  modelId: z.string().trim().optional(),
  budgetAction: BudgetDecisionSchema.optional(),
  httpStatusClass: FinOpsStatusClassSchema.optional(),
  repoSlug: z.string().trim().max(256).optional(),
  projectTag: z.string().trim().max(128).optional(),
  workflowType: FinOpsWorkflowTypeSchema.optional(),
  conversationId: z.string().trim().max(128).optional(),
  search: z.string().trim().optional(),
  from: OptionalQueryIsoDatetimeSchema,
  to: OptionalQueryIsoDatetimeSchema,
  limit: z.coerce.number().int().min(1).max(500).default(100),
  page: z.coerce.number().int().min(1).default(1),
  offset: z.coerce.number().int().min(0).optional(),
});

export const AdminKeysQuerySchema = z.object({
  status: z.enum(['all', 'active', 'expiring_soon', 'expired', 'revoked']).default('active'),
  authPhase: z
    .enum(['all', 'phase1_portal', 'phase2_broker', 'mtls_cert', 'citizen_dpop', 'eval_runner'])
    .default('all'),
  buId: z.string().trim().max(128).optional(),
  teamId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const SocLogsQuerySchema = z.object({
  buId: z.string().trim().optional(),
  verdict: ModelArmorVerdictSchema.optional(),
  /** Records nobody has looked at yet count as `open`. */
  triageStatus: z.enum(['open', 'investigating', 'resolved', 'false_positive']).optional(),
  search: z.string().trim().optional(),
  from: OptionalQueryIsoDatetimeSchema,
  to: OptionalQueryIsoDatetimeSchema,
  limit: z.coerce.number().int().min(1).max(500).default(100),
  page: z.coerce.number().int().min(1).default(1),
  offset: z.coerce.number().int().min(0).optional(),
  includeFullBody: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  includeTest: OptionalQueryBooleanSchema,
  includeEval: OptionalQueryBooleanSchema,
});

export const AdminAuditLogsQuerySchema = z.object({
  action: z.string().trim().max(64).optional(),
  kind: z.enum(ADMIN_CHANGE_KINDS).optional(),
  actorEmail: z.string().trim().max(120).optional(),
  buId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(120).optional(),
  from: OptionalQueryIsoDatetimeSchema,
  to: OptionalQueryIsoDatetimeSchema,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  page: z.coerce.number().int().min(1).default(1),
  offset: z.coerce.number().int().min(0).optional(),
});

export const TopUpsQuerySchema = z.object({
  status: TopUpStatusSchema.optional(),
  scopeType: TopUpScopeTypeSchema.optional(),
  requesterUserId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(128).optional(),
  q: z.string().trim().max(128).optional(),
  from: z.string().trim().max(64).optional(),
  to: z.string().trim().max(64).optional(),
  day: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'day must be YYYY-MM-DD')
    .optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
});

// ---------------------------------------------------------------------------
// (h) Starter Bootstrap, Capabilities, Session Auth & First-Time Onboarding Schemas
// ---------------------------------------------------------------------------

export const BootstrapTeamSpecSchema = z.object({
  teamId: SlugIdSchema,
  name: z.string().trim().min(2).max(120),
  managerEmail: z.string().trim().email().optional(),
  monthlyUsdLimit: z.number().min(0).max(1_000_000),
});

export const BootstrapBusinessUnitSpecSchema = z.object({
  buId: SlugIdSchema,
  name: z.string().trim().min(2).max(120),
  costCenter: z.string().trim().max(64).nullable().optional(),
  buAdminEmail: OptionalNullableEmailSchema.optional(),
  monthlyUsdLimit: z.number().min(0).max(5_000_000),
  teams: z.array(BootstrapTeamSpecSchema).min(1),
});

export const BootstrapDefaultUserPolicySchema = z
  .object({
    monthlyUsdLimit: z.number().min(0).max(500_000).default(0),
    monthlyUncapped: z.boolean().optional(),
    dailyUsdLimit: z.number().min(0).max(100_000).nullable().default(25),
    alertPct1: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct1),
    alertPct2: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.alertPct2),
    downgradePct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.downgradePct),
    hardStopPct: z.number().int().min(1).max(100).default(DEFAULT_BUDGET_THRESHOLDS.hardStopPct),
  })
  .refine((v) => v.alertPct1 <= v.alertPct2 && v.alertPct2 <= v.downgradePct && v.downgradePct <= v.hardStopPct, {
    message: 'Budget threshold percentages must be monotonically non-decreasing',
  });

export const BootstrapInitialAdminSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().min(2).max(120).optional(),
  teamId: SlugIdSchema.optional(),
  role: UserRoleSchema.default('org_admin'),
  monthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  monthlyUncapped: z.boolean().optional(),
  dailyUsdLimit: z.number().min(0).max(100_000).nullable().optional(),
});

export const BootstrapIdpConfigSchema = z.object({
  activeProvider: IdpProviderSchema.optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  allowLocalSelfRegistration: z.boolean().optional(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  autoOffboardEnabled: z.boolean().optional(),
});

export const BootstrapRoleMappingSchema = z.object({
  idpProvider: IdpProviderSchema.optional(),
  idpGroupId: z.string().trim().min(2).max(200),
  idpGroupName: z.string().trim().min(2).max(150),
  teamId: SlugIdSchema,
  assignedRole: UserRoleSchema.default('developer'),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const BootstrapConfigSchema = z.object({
  organization: z.object({
    orgId: SlugIdSchema,
    name: z.string().trim().min(2).max(120),
    costCenter: z.string().trim().max(64).nullable().optional(),
    monthlyUsdLimit: z.number().min(0).max(10_000_000),
  }),
  businessUnits: z.array(BootstrapBusinessUnitSpecSchema).min(1),
  defaultUserPolicy: BootstrapDefaultUserPolicySchema.default({
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    dailyUsdLimit: 25,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
  }),
  idp: BootstrapIdpConfigSchema.optional(),
  roleMappings: z.array(BootstrapRoleMappingSchema).max(100).optional(),
  initialAdmins: z.array(BootstrapInitialAdminSchema).default([]),
});

export const EnabledOidcSourceSummarySchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  isPrimary: z.boolean(),
  allowedDomains: z.array(z.string()).optional(),
});

export const EnabledSsoSourceSummarySchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  protocol: z.enum(['oidc', 'saml']),
  isPrimary: z.boolean(),
  startUrl: z.string().min(1),
  allowedDomains: z.array(z.string()).optional(),
});

export const OpsCapabilitiesSchema = z.object({
  authMode: AuthModeSchema,
  authPosture: AuthPostureModeSchema.optional(),
  seedMode: SeedModeSchema,
  enableGatewaySimulator: z.boolean(),
  liveGatewayConnected: z.boolean().default(false),
  telemetrySource: z.enum(['bigquery', 'sql']),
  socViewerEnabled: z.boolean(),
  billingExportConfigured: z.boolean(),
  selfServeInviteRequired: z.boolean(),
  selfServeAllowedDomains: z
    .array(z.string())
    .nullable()
    .transform((v) => v ?? undefined)
    .optional(),
  onboardingCompleted: z.boolean(),
  activeIdpProvider: IdpProviderSchema,
  oidcSsoReady: z.boolean(),
  oidcProviderLabel: z.string(),
  unmappedUserPolicy: UnmappedUserPolicySchema,
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  allowLocalSelfRegistration: z.boolean(),
  bootstrapAdminRetired: z.boolean(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  allowBootstrapRecovery: z.boolean().optional(),
  controlPlaneServiceAccountEmail: z.string().nullable().optional(),
  gcpProjectId: z.string().nullable().optional(),
  directVertexPaygConfigured: z.boolean().optional(),
  billingModel: z.literal('vertex_payg').optional(),
  allowPhase1StaticKeys: z.boolean().optional(),
  allowManagedVaultApiKeys: z.boolean().optional(),
  allowPrivateVpcEndpoints: z.boolean().optional(),
  allowedPrivateEndpointHosts: AllowedPrivateEndpointHostsSchema.nullable()
    .transform((v) => v ?? undefined)
    .optional(),
  mtlsEnabled: z.boolean().optional(),
  activePhase1KeyCount: z
    .number()
    .int()
    .min(0)
    .nullable()
    .transform((v) => v ?? undefined)
    .optional(),
  activeEnrolledDeviceCount: z
    .number()
    .int()
    .min(0)
    .nullable()
    .transform((v) => v ?? undefined)
    .optional(),
  orgTimeZone: z.string().optional(),
  deploymentProfile: DeploymentProfileSchema.optional(),
  zeroExposureBrokerEnabled: z.boolean().optional(),
  brokerPublicUrl: z.string().optional(),
  setupBaseUrl: z.string().optional(),
  maxDevicesPerUser: z.number().int().min(1).max(10).optional(),
  brokerAccessTokenTtlSeconds: z.number().int().min(300).max(3600).optional(),
  agyConnectBinariesAvailable: z.boolean().optional(),
  distIdeExtensionEnabled: z.boolean().optional(),
  distDesktopInstallerEnabled: z.boolean().optional(),
  distMdmKitsEnabled: z.boolean().optional(),
  distBrowserWorkspaceEnabled: z.boolean().optional(),
  distTerminalAgentEnabled: z.boolean().optional(),
  allowPipeToShellInstallers: z.boolean().optional(),
  copilotEnabled: z.boolean().optional(),
  copilotDefaultModelId: z.string().nullable().optional(),
  copilotSmallTaskModelId: z.string().nullable().optional(),
  claudeCodeEnabled: z.boolean().optional(),
  claudeCodeDefaultModelId: z.string().nullable().optional(),
  claudeCodeSmallTaskModelId: z.string().nullable().optional(),
  claudeCodeOpusModelId: z.string().nullable().optional(),
  claudeCodeSonnetModelId: z.string().nullable().optional(),
  claudeCodeDisableNonessentialTraffic: z.boolean().optional(),
  codexEnabled: z.boolean().optional(),
  codexDefaultModelId: z.string().nullable().optional(),
  codexReasoningEffort: CodexReasoningEffortSchema.nullable().optional(),
  primaryDistributionChannel: PrimaryDistributionChannelSchema.optional(),
  extensionPublisherId: z.string().optional(),
  extensionMarketplaceUrl: z.string().nullable().optional(),
  officialDownloadDomain: z.string().nullable().optional(),
  hostedCloudIdeUrl: z.string().nullable().optional(),
  displayCurrency: DisplayCurrencySchema.optional().default('USD'),
  exchangeRateToUsd: z.number().positive().max(100_000).optional().default(1),
  billingCycleStartDay: z.number().int().min(1).max(28).optional(),
  deployedPromptAuditRetentionDays: z.number().int().min(1).max(3650).optional(),
  enabledOidcSources: z.array(EnabledOidcSourceSummarySchema).optional(),
  enabledSsoSources: z.array(EnabledSsoSourceSummarySchema).optional(),
  emailTransport: EmailTransportSchema.nullable()
    .transform((v) => v ?? undefined)
    .optional(),
  scimBaseUrl: z.string().nullable().optional(),
  iapProtected: z.boolean().optional(),
  modelGardenMaasOnly: z.boolean().optional(),
  canEnableModelGardenModels: z.boolean().optional(),
});

export const MdmConfigProfileSchema = z.enum(['mtls', 'phase1', 'phase2', 'direct_paygo']);

export const DirectPaygoLocationSchema = z.enum(['global', 'us', 'eu']);

/**
 * Matches Antigravity `admin_settings.schema.json` `authControls.wifProvider`:
 * `locations/<location>/workforcePools/<pool>/providers/<provider>`
 * (optional leading `//iam.googleapis.com/` prefix is accepted).
 */
export const WIF_PROVIDER_RESOURCE_REGEX =
  /^(?:\/\/iam\.googleapis\.com\/)?locations\/[^/\s]+\/workforcePools\/[^/\s]+\/providers\/[^/\s]+$/;

export const DirectPaygoMdmQuerySchema = z.object({
  gcpProjectId: z
    .string()
    .trim()
    .refine(
      (v) => v === '' || GCP_PROJECT_ID_REGEX.test(v),
      'gcpProjectId must be a valid lowercase Google Cloud project ID',
    )
    .optional(),
  gcpLocation: DirectPaygoLocationSchema.default('global'),
  wifProvider: z
    .string()
    .trim()
    .refine(
      (v) => v === '' || WIF_PROVIDER_RESOURCE_REGEX.test(v),
      'wifProvider must match locations/<location>/workforcePools/<pool>/providers/<provider>',
    )
    .optional(),
});

export const OnboardingStateSchema = z.object({
  completed: z.boolean(),
  currentStep: z.number().int().min(1).max(4),
  stepsCompleted: z.record(z.string(), z.boolean()),
  completedBy: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export const AuthRegisterInputSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().min(2).max(120),
  password: z.string().min(10, 'Password must be at least 10 characters').max(128),
  teamId: z.string().trim().min(1).max(64),
  inviteCode: z.string().trim().max(128).optional(),
});

export const AuthLoginInputSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  password: z.string().min(1, 'Password is required').max(128),
  totpCode: z
    .string()
    .trim()
    .max(16)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  recoveryCode: z
    .string()
    .trim()
    .max(64)
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
});

export const AuthSessionResponseSchema = z.object({
  authenticated: z.literal(true),
  user: UserSchema,
  onboardingCompleted: z.boolean(),
  authMethod: AuthMethodSchema.optional(),
});

export const MfaSetupResponseSchema = z.object({
  secretBase32: z.string().min(1),
  otpauthUri: z.string().min(1),
  mfaEnabled: z.boolean(),
  recoveryCodes: z.array(z.string().min(1)).optional(),
});

export const MfaEnrollResponseSchema = MfaSetupResponseSchema;

export const MfaVerifyResponseSchema = z.object({
  mfaEnabled: z.boolean(),
  recoveryCodes: z.array(z.string().min(1)).optional(),
});

export const AuthLoginMethodProviderSchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  protocol: AuthLoginMethodProtocolSchema,
  isPrimary: z.boolean(),
  startUrl: z.string().min(1),
  domainCount: z.number().int().min(0),
});

export const PublicLoginMethodsResponseSchema = z.object({
  authPosture: AuthPostureModeSchema,
  localAuthEnabled: z.boolean(),
  allowSelfRegistration: z.boolean(),
  onboardingCompleted: z.boolean(),
  autoRedirectSso: z.boolean(),
  iapProtected: z.boolean(),
  breakGlassAvailable: z.boolean(),
  hrdEnabled: z.boolean(),
  providers: z.array(AuthLoginMethodProviderSchema),
  deviceFlowSupported: z.boolean(),
});

export const AuthDiscoverInputSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
});

export const AuthDiscoverResponseSchema = z.object({
  strategy: AuthDiscoverStrategySchema,
  provider: AuthLoginMethodProviderSchema.optional(),
});

export const AuthPostureBlockerSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  severity: z.enum(['error', 'warning']).optional(),
});

export const VerifiedAdminSsoSourceSummarySchema = z.object({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  provider: IdpProviderSchema,
  verifiedAt: z.string().min(1),
  verifiedEmail: z.string().nullable().optional(),
});

export const UnlinkedLocalUserSampleSchema = z.object({
  userId: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1),
  role: UserRoleSchema,
});

export const AuthPostureReadinessResponseSchema = z.object({
  currentPosture: AuthPostureModeSchema,
  localAuthEnabled: z.boolean(),
  autoRedirectSso: z.boolean(),
  requireAdminMfa: z.boolean().optional(),
  canDisableLocalAuth: z.boolean(),
  blockers: z.array(AuthPostureBlockerSchema),
  verifiedAdminSsoSources: z.array(VerifiedAdminSsoSourceSummarySchema),
  unlinkedLocalUsersCount: z.number().int().min(0),
  unlinkedLocalUsersSample: z.array(UnlinkedLocalUserSampleSchema),
  unlinkedLocalDeviceCount: z.number().int().min(0),
  breakGlassConfigured: z.boolean(),
  enabledExternalSourceCount: z.number().int().min(0),
});

export const UpdateAuthPostureInputSchema = z.object({
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
});

export const OnboardingTestIdpInputSchema = z.object({
  sourceId: OptionalNullableSourceIdSchema.optional(),
  provider: IdpProviderSchema,
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  allowedDomains: z
    .array(NormalizedDomainSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  stagedMappings: z.array(StagedIdpGroupMappingInputSchema).max(200).optional(),
  testUserEmail: z
    .union([
      z.literal(''),
      z.null(),
      z
        .string()
        .trim()
        .email()
        .transform((v) => v.toLowerCase()),
    ])
    .transform((v) => (v === '' || v === null ? undefined : v))
    .optional(),
  sampleGroups: z
    .array(z.string().trim().max(200))
    .max(200)
    .transform((arr) => arr.filter((g) => g.length > 0))
    .optional(),
  persistStatus: z.boolean().optional(),
});

export const OnboardingSaveIdpInputSchema = z.object({
  activeProvider: IdpProviderSchema,
  entraTenantId: z.string().trim().max(128).optional(),
  entraClientId: z.string().trim().max(128).optional(),
  entraIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  gcpClientId: z.string().trim().max(256).optional(),
  gcpDomain: z.string().trim().max(128).optional(),
  gcpCustomerId: z.string().trim().max(64).optional(),
  oidcIssuerUrl: OptionalSafeHttpsIssuerUrlSchema.optional(),
  oidcClientId: z.string().trim().max(256).optional(),
  oidcGroupsClaim: z.string().trim().min(1).max(64).optional(),
  oidcScopes: z.string().trim().max(512).optional(),
  oidcAcrValues: z.string().trim().max(256).optional(),
  oidcCitizenIdClaim: z.string().trim().max(64).optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
  clientSecretRef: OptionalNullableClientSecretRefSchema.optional(),
  scimEnabled: z.boolean().optional(),
  allowLocalSelfRegistration: z.boolean().optional(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  syncIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  autoOffboardEnabled: z.boolean().optional(),
});

export const OnboardingRoleMappingRuleSchema = z.object({
  idpProvider: IdpProviderSchema,
  idpGroupId: z.string().trim().min(2).max(200),
  idpGroupName: z.string().trim().min(2).max(150),
  orgId: z.string().trim().min(1).optional(),
  buId: z.string().trim().min(1).optional(),
  teamId: z.string().trim().min(1),
  assignedRole: UserRoleSchema.default('developer'),
  priority: z.number().int().min(1).max(1000).default(100),
});

export const OnboardingSaveRoleMappingsInputSchema = z.object({
  replaceExisting: z.boolean().default(false),
  mappings: z.array(OnboardingRoleMappingRuleSchema).max(100),
  unmappedUserPolicy: UnmappedUserPolicySchema.optional(),
  roleManagementMode: IdpRoleManagementModeSchema.optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
});

export const OnboardingRoleMappingsInputSchema = OnboardingSaveRoleMappingsInputSchema;

export const AuthPostureSchema = z.enum(['standalone_local', 'hybrid', 'idp_enforced']);

export const SegregationOfDutiesRuleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
});

export const RolePermissionMatrixEntrySchema = z.object({
  role: UserRoleSchema,
  label: z.string().min(1),
  scope: z.string().min(1),
  summary: z.string().min(1),
  description: z.string().optional(),
  canViewOrgAndFinops: z.boolean(),
  canManageOrgAndBus: z.boolean(),
  canManageTeams: z.boolean(),
  canManageUsers: z.boolean(),
  canEditMemberCaps: z.boolean(),
  canApproveTopUps: z.boolean(),
  canIssueEmergencyTopUp: z.boolean(),
  canManageModelsAndVault: z.boolean(),
  canViewModels: z.boolean(),
  canUseGatewaySimulator: z.boolean(),
  canViewSystemHealth: z.boolean(),
  canViewHealth: z.boolean(),
  canManageSettingsAndGuardrails: z.boolean(),
  canViewSettingsReadOnly: z.boolean(),
  canManageIdentityAndSync: z.boolean(),
  canViewIdentityReadOnly: z.boolean(),
  canViewRolesMatrix: z.boolean(),
  canManageDevicesAndKeys: z.boolean(),
  canViewFinopsAndToolAudit: z.boolean(),
  canViewSocPromptAudit: z.boolean(),
  canViewSocAudit: z.boolean(),
  canTriageSocAudit: z.boolean(),
  canViewAdminAudit: z.boolean(),
  canApprove: z.boolean(),
  viewSoc: z.boolean(),
  manageModelsAndOps: z.boolean(),
  manageBudgets: z.boolean(),
  developerPortal: z.boolean(),
  canEditOrgStructure: z.boolean(),
  permissions: z
    .object({
      viewOverview: z.boolean(),
      manageHierarchy: z.boolean(),
      manageBudgets: z.boolean(),
      approveTopups: z.boolean(),
      manageModelsAndOps: z.boolean(),
      manageIdentityAndOnboarding: z.boolean(),
      viewFinopsLogs: z.boolean(),
      viewSocAuditLogs: z.boolean(),
      useDeveloperPortal: z.boolean(),
    })
    .optional(),
});

export const RolesMatrixResponseSchema = z.object({
  authPosture: AuthPostureSchema,
  roleManagementMode: IdpRoleManagementModeSchema,
  activeProvider: IdpProviderSchema,
  autoOffboardEnabled: z.boolean(),
  syncIntervalMinutes: z.number().int().min(1).max(1440),
  currentUserRole: UserRoleSchema,
  scopeLabel: z.string().min(1),
  roles: z.array(
    RolePermissionMatrixEntrySchema.extend({
      activeUserCount: z.number().int().min(0),
      mappedGroupCount: z.number().int().min(0),
    }),
  ),
  segregationOfDuties: z.array(SegregationOfDutiesRuleSchema),
});

export const OnboardingTestBillingInputSchema = z.object({
  bqBillingExportTable: z
    .string()
    .trim()
    .refine(
      isValidBigQueryTableFqn,
      'BigQuery table must match project.dataset.table (letters, digits, _, -)',
    ),
});

export const OnboardingNewTeamInputSchema = z.object({
  buId: z.string().trim().min(1),
  teamId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(120),
  managerEmail: OptionalNullableEmailSchema.optional(),
  monthlyUsdLimit: z.number().min(0).max(1_000_000),
});

export const OnboardingSaveBillingInputSchema = z
  .object({
    orgId: z.string().trim().min(1).optional(),
    orgName: z.string().trim().min(2).max(120).optional(),
    orgCostCenter: z.string().trim().max(64).nullable().optional(),
    orgMonthlyUsdLimit: z.number().min(0).max(10_000_000).optional(),
    businessUnits: z
      .array(
        z.object({
          buId: z.string().trim().min(1),
          name: z.string().trim().min(2).max(120).optional(),
          monthlyUsdLimit: z.number().min(0).max(5_000_000),
        }),
      )
      .optional(),
    teams: z
      .array(
        z.object({
          teamId: z.string().trim().min(1),
          name: z.string().trim().min(2).max(120).optional(),
          monthlyUsdLimit: z.number().min(0).max(1_000_000),
        }),
      )
      .optional(),
    newTeams: z.array(OnboardingNewTeamInputSchema).max(50).optional(),
    alertPct1: z.number().int().min(1).max(100).optional(),
    alertPct2: z.number().int().min(1).max(100).optional(),
    downgradePct: z.number().int().min(1).max(100).optional(),
    hardStopPct: z.number().int().min(1).max(100).optional(),
    bqBillingExportTable: OptionalNullableBigQueryTableSchema.optional(),
  })
  .refine(
    (v) => {
      const a1 = v.alertPct1 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct1;
      const a2 = v.alertPct2 ?? DEFAULT_BUDGET_THRESHOLDS.alertPct2;
      const dg = v.downgradePct ?? DEFAULT_BUDGET_THRESHOLDS.downgradePct;
      const hs = v.hardStopPct ?? DEFAULT_BUDGET_THRESHOLDS.hardStopPct;
      return a1 <= a2 && a2 <= dg && dg <= hs;
    },
    { message: 'Budget threshold percentages must satisfy alertPct1 <= alertPct2 <= downgradePct <= hardStopPct' },
  );

export const OnboardingCompleteInputSchema = z.object({
  retireBootstrapAdmin: z.boolean().optional(),
  localAuthEnabled: z.boolean().optional(),
  autoRedirectSso: z.boolean().optional(),
  requireAdminMfa: z.boolean().optional(),
  allowPhase1StaticKeys: z.boolean().optional(),
  gatewayPublicHost: z.string().trim().min(1).max(256).optional(),
  newAdminPassword: z
    .union([
      z.literal(''),
      z.string().min(10, 'Admin password must be at least 10 characters').max(128),
    ])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
  samlEntityId: OptionalNullableSamlEntityIdSchema.optional(),
  samlSsoUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlCertificatePem: OptionalNullableSamlCertSchema.optional(),
  samlCertPem: OptionalNullableSamlCertSchema.optional(),
  samlMetadataUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  samlAllowIdpInitiated: z.boolean().optional(),
});

export const OnboardingUserItemSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  displayName: z.string().trim().min(2).max(120),
  teamId: z.string().trim().min(1),
  role: UserRoleSchema.default('developer'),
  monthlyUsdLimit: z.number().min(0).max(500_000).default(100),
  dailyUsdLimit: z.number().min(0).max(100_000).nullable().default(25),
  tempPassword: z
    .union([z.literal(''), z.string().min(10, 'Temporary password must be at least 10 characters').max(128)])
    .transform((v) => (v === '' ? undefined : v))
    .optional(),
});

export const OnboardingSaveUsersInputSchema = z.object({
  users: z.array(OnboardingUserItemSchema).max(100),
});

// ---------------------------------------------------------------------------
// (j) FinOps Efficiency, Chargeback, FOCUS 1.2 & Executive Digest Schemas
// ---------------------------------------------------------------------------

export const FinOpsEfficiencyQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('14d'),
  month: BillingMonthParamSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  source: TelemetrySourceIdSchema.default('all'),
  provider: ModelProviderFilterSchema.default('all'),
  modelId: z.string().trim().max(128).optional(),
  clientSurface: z.string().trim().max(64).optional(),
});

export const ChargebackQuerySchema = z.object({
  scopeType: z.enum(['org', 'bu', 'team']).optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('mtd'),
  month: BillingMonthParamSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  source: TelemetrySourceIdSchema.default('all'),
  provider: ModelProviderFilterSchema.default('all'),
});

export const SendFinOpsDigestInputSchema = z.object({
  target: z.enum(['slack', 'teams', 'all']).default('all'),
  scopeType: z.enum(['org', 'bu', 'team']).optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('7d'),
  month: BillingMonthParamSchema,
});

// ---------------------------------------------------------------------------
// (k) Dual-Layer Antigravity Tool & Agentic Usage Schemas
// ---------------------------------------------------------------------------

export const ToolCategorySchema = z.enum([
  'filesystem',
  'terminal',
  'code_search',
  'web_browser',
  'mcp',
  'subagent',
  'planning',
  'hook',
  'command',
  'other',
]);

export const ToolTelemetrySourceSchema = z.enum(['gateway_wire', 'client_otlp']);
export const ToolEventKindSchema = z.enum([
  'tool_execution',
  'agent_turn',
  'hook_execution',
  'command_usage',
]);
export const ToolExecutionStatusSchema = z.enum([
  'DONE',
  'ERROR',
  'CANCELED',
  'DENIED',
  'PROPOSED',
]);

export const ToolAnalyticsQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('14d'),
  month: BillingMonthParamSchema,
  toolCategory: z.union([z.literal('all'), ToolCategorySchema]).default('all'),
  mcpServer: z.string().trim().max(96).optional(),
  telemetrySource: z.union([z.literal('all'), ToolTelemetrySourceSchema]).default('all'),
  search: z.string().trim().max(120).optional(),
  sortBy: z
    .enum(['invocations_desc', 'spend_desc', 'error_rate_desc', 'latency_desc', 'name_asc'])
    .default('invocations_desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const ToolLogsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  toolCategory: ToolCategorySchema.optional(),
  mcpServer: z.string().trim().max(96).optional(),
  status: ToolExecutionStatusSchema.optional(),
  telemetrySource: ToolTelemetrySourceSchema.optional(),
  eventKind: ToolEventKindSchema.optional(),
  buId: z.string().trim().max(128).optional(),
  teamId: z.string().trim().max(128).optional(),
  userId: z.string().trim().max(128).optional(),
  from: OptionalQueryIsoDatetimeSchema,
  to: OptionalQueryIsoDatetimeSchema,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// ---------------------------------------------------------------------------
// (l) Zero-Key-Exposure Broker, Devices, Partner Federation & MDM Schemas
// ---------------------------------------------------------------------------

export const EcP256PublicJwkSchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z
    .string()
    .trim()
    .min(42)
    .max(46)
    .regex(/^[A-Za-z0-9_-]+$/, 'P-256 JWK x coordinate must be unpadded base64url'),
  y: z
    .string()
    .trim()
    .min(42)
    .max(46)
    .regex(/^[A-Za-z0-9_-]+$/, 'P-256 JWK y coordinate must be unpadded base64url'),
});

export const EnrolledDeviceStatusSchema = z.enum(['active', 'revoked']);

export const EnrolledDeviceSchema = z.object({
  deviceId: z.string().min(1),
  userId: z.string().min(1),
  userEmail: z.string().email(),
  userDisplayName: z.string().optional(),
  buId: z.string().optional(),
  teamId: z.string().optional(),
  deviceName: z.string().min(1),
  os: z.string().min(1),
  arch: z.string().min(1),
  clientVersion: z.string(),
  jwkThumbprint: z.string().min(1),
  status: EnrolledDeviceStatusSchema,
  createdAt: z.string(),
  lastSeenAt: z.string(),
  revokedAt: z.string().nullable(),
  revokeReason: z.string().nullable(),
});

export const PaginatedDevicesResponseSchema = z.object({
  generatedAt: z.string(),
  items: z.array(EnrolledDeviceSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  totalPages: z.number().int().min(1),
});

export const BrokerAllowedModelEntrySchema = z.object({
  modelId: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  provider: ModelProviderSchema,
  tier: ModelTierSchema,
  supportsThinking: z.boolean(),
  supportsThoughtCirculation: z.boolean().optional(),
  effortLevels: EffortLevelsOverrideSchema,
});

export const BrokerDeviceStartInputSchema = z.object({
  deviceName: z.string().trim().min(1).max(128),
  os: z.string().trim().min(1).max(32),
  arch: z.string().trim().min(1).max(32),
  clientVersion: z.string().trim().min(1).max(64).default('unknown'),
  publicJwk: EcP256PublicJwkSchema,
  codeChallenge: z
    .string()
    .trim()
    .min(43)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/, 'PKCE S256 codeChallenge must be base64url encoded'),
});

export const BrokerDeviceApproveInputSchema = z
  .object({
    enrollmentId: z.string().trim().min(1).max(128).optional(),
    userCode: z.string().trim().min(4).max(32).optional(),
  })
  .refine((val) => Boolean(val.enrollmentId || val.userCode), {
    message: 'Either enrollmentId or userCode is required',
  });

export const PendingDeviceEvictionPreviewSchema = z.object({
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  os: z.string().min(1),
  arch: z.string().min(1),
  lastSeenAt: z.string().nullable(),
});

export const PendingDeviceEnrollmentInfoSchema = z.object({
  enrollmentId: z.string().min(1),
  deviceName: z.string().min(1),
  os: z.string().min(1),
  arch: z.string().min(1),
  clientVersion: z.string(),
  requestIpPrefix: z.string().nullable(),
  approverIpPrefix: z.string().nullable().optional(),
  ipPrefixMismatch: z.boolean().optional(),
  maxDevicesPerUser: z.number().int().min(1).max(10).optional(),
  activeDeviceCount: z.number().int().min(0).optional(),
  willSignOutDevices: z.array(PendingDeviceEvictionPreviewSchema).optional(),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

export const PendingDeviceEnrollmentResponseSchema = PendingDeviceEnrollmentInfoSchema;

export const BrokerDeviceCompleteInputSchema = z.object({
  enrollmentId: z.string().trim().min(1).max(128),
  exchangeCode: z.string().trim().min(8).max(256),
  codeVerifier: z
    .string()
    .trim()
    .min(43)
    .max(128)
    .regex(/^[A-Za-z0-9._~-]+$/, 'PKCE codeVerifier contains invalid characters'),
});

export const BrokerBootstrapCompleteInputSchema = z.object({
  bootstrapCode: z.string().trim().min(8).max(256),
  deviceName: z.string().trim().min(1).max(128),
  os: z.string().trim().min(1).max(32),
  arch: z.string().trim().min(1).max(32),
  clientVersion: z.string().trim().min(1).max(64).default('unknown'),
  publicJwk: EcP256PublicJwkSchema,
});

export const BrokerTokenRefreshInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  refreshToken: z.string().trim().min(8).max(512),
  clientVersion: z.string().trim().min(1).max(64).optional(),
});

export const BrokerTopUpRequestSchema = z
  .object({
    scopeType: TopUpScopeTypeSchema.default('user'),
    scopeId: z.string().trim().min(1).max(128).optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
    requestedUsd: z.number().positive().max(100_000),
    durationDays: z.number().int().min(1).max(31).optional(),
    targetPeriod: TopUpTargetPeriodSchema.optional(),
    justification: z.string().trim().min(5).max(500),
  })
  .transform((val) => ({
    ...val,
    durationDays: val.durationDays ?? (val.scopeType === 'user' ? 1 : 7),
  }));

export const BrokerRevokeInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  refreshToken: z.string().trim().min(1).max(512).optional(),
  reason: z.string().trim().max(200).optional(),
});

export const PartnerVerificationMethodSchema = z.enum([
  'jwks_url',
  'public_key_pem',
  'hmac_secret',
]);

const OptionalNullablePemSchema = z
  .union([z.literal(''), z.null(), z.string().trim().min(32).max(8192)])
  .transform((val) => (val === '' ? null : val));

const OptionalNullableSecretEnvVarSchema = z
  .union([
    z.literal(''),
    z.null(),
    z
      .string()
      .trim()
      .min(2)
      .max(128)
      .regex(/^[A-Za-z0-9._-]+$/, 'Secret reference must contain only alphanumeric, ".", "_", or "-"'),
  ])
  .transform((val) => (val === '' ? null : val));

export const PartnerFederationConfigSchema = z.object({
  partnerId: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  issuer: z.string().min(1),
  audience: z.string().min(1),
  verificationMethod: PartnerVerificationMethodSchema,
  jwksUrl: z.string().nullable(),
  publicKeyPem: z.string().nullable(),
  secretEnvVar: z.string().nullable(),
  citizenIdClaim: z.string().min(1),
  emailDomainFallback: z.string().min(1),
  defaultTeamId: z.string().nullable(),
  allowedTeamIds: z.array(z.string().trim().min(1).max(64)).max(50).optional().default([]),
  allowAutoProvision: z.boolean(),
  defaultMonthlyUsdLimit: z.number().min(0),
  defaultDailyUsdLimit: z.number().min(0),
  maxParallelRequests: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreatePartnerFederationInputSchema = z
  .object({
    partnerId: SlugIdSchema.optional(),
    name: z.string().trim().min(2).max(120),
    enabled: z.boolean().default(true),
    issuer: z.string().trim().min(2).max(512),
    audience: z.string().trim().min(1).max(256),
    verificationMethod: PartnerVerificationMethodSchema,
    jwksUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
    publicKeyPem: OptionalNullablePemSchema.optional().default(null),
    secretEnvVar: OptionalNullableSecretEnvVarSchema.optional().default(null),
    citizenIdClaim: z.string().trim().min(1).max(64).default('pid'),
    emailDomainFallback: z.string().trim().min(2).max(128).default('citizen.gov.local'),
    defaultTeamId: OptionalNullableTeamIdSchema.optional().default(null),
    allowedTeamIds: z.array(z.string().trim().min(1).max(64)).max(50).optional().default([]),
    allowAutoProvision: z.boolean().default(true),
    defaultMonthlyUsdLimit: z.number().min(0).max(500_000).default(10),
    defaultDailyUsdLimit: z.number().min(0).max(100_000).default(2),
    maxParallelRequests: z.number().int().min(1).max(1000).default(2),
  })
  .superRefine((val, ctx) => {
    if (val.verificationMethod === 'jwks_url' && !val.jwksUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jwksUrl'],
        message: 'jwksUrl is required when verificationMethod is jwks_url',
      });
    }
    if (val.verificationMethod === 'public_key_pem' && !val.publicKeyPem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['publicKeyPem'],
        message: 'publicKeyPem is required when verificationMethod is public_key_pem',
      });
    }
    if (val.verificationMethod === 'hmac_secret' && !val.secretEnvVar) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secretEnvVar'],
        message: 'secretEnvVar is required when verificationMethod is hmac_secret',
      });
    }
  });

export const UpdatePartnerFederationInputSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  enabled: z.boolean().optional(),
  issuer: z.string().trim().min(2).max(512).optional(),
  audience: z.string().trim().min(1).max(256).optional(),
  verificationMethod: PartnerVerificationMethodSchema.optional(),
  jwksUrl: OptionalNullableSafeHttpsUrlSchema.optional(),
  publicKeyPem: OptionalNullablePemSchema.optional(),
  secretEnvVar: OptionalNullableSecretEnvVarSchema.optional(),
  citizenIdClaim: z.string().trim().min(1).max(64).optional(),
  emailDomainFallback: z.string().trim().min(2).max(128).optional(),
  defaultTeamId: OptionalNullableTeamIdSchema.optional(),
  allowedTeamIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  allowAutoProvision: z.boolean().optional(),
  defaultMonthlyUsdLimit: z.number().min(0).max(500_000).optional(),
  defaultDailyUsdLimit: z.number().min(0).max(100_000).optional(),
  maxParallelRequests: z.number().int().min(1).max(1000).optional(),
});

export const PartnerTestConnectionInputSchema = z
  .object({
    partnerId: SlugIdSchema.optional(),
    issuer: z.string().trim().min(2).max(512),
    audience: z.string().trim().min(1).max(256),
    verificationMethod: PartnerVerificationMethodSchema,
    jwksUrl: OptionalNullableSafeHttpsUrlSchema.optional().default(null),
    publicKeyPem: OptionalNullablePemSchema.optional().default(null),
    secretEnvVar: OptionalNullableSecretEnvVarSchema.optional().default(null),
  })
  .superRefine((val, ctx) => {
    if (val.verificationMethod === 'jwks_url' && !val.jwksUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jwksUrl'],
        message: 'jwksUrl is required when verificationMethod is jwks_url',
      });
    }
    if (val.verificationMethod === 'public_key_pem' && !val.publicKeyPem) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['publicKeyPem'],
        message: 'publicKeyPem is required when verificationMethod is public_key_pem',
      });
    }
    if (val.verificationMethod === 'hmac_secret' && !val.secretEnvVar) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secretEnvVar'],
        message: 'secretEnvVar is required when verificationMethod is hmac_secret',
      });
    }
  });

export const PartnerLiveTestResponseSchema = z.object({
  ok: z.boolean(),
  verificationMethod: PartnerVerificationMethodSchema,
  latencyMs: z.number().min(0),
  message: z.string(),
  keyCount: z.number().int().min(0).optional(),
  keyIds: z.array(z.string()).optional(),
  algorithmHint: z.string().optional(),
  remediation: z.string().nullable().optional(),
});

export const PartnerHandoffInputSchema = z.object({
  assertion: z.string().trim().min(10).max(16_384),
  partnerId: SlugIdSchema.optional(),
  teamId: z.string().trim().min(1).max(64).optional(),
  recaptchaToken: z.string().trim().min(1).max(4096).optional(),
});

export const DevicesQuerySchema = z.object({
  status: z.enum(['all', 'active', 'revoked']).default('all'),
  buId: z.string().trim().max(128).optional(),
  teamId: z.string().trim().max(128).optional(),
  userId: z.string().trim().max(128).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const EnrollmentDeepLinksSchema = z.object({
  antigravityIde: z.string().min(1),
  desktopApp: z.string().min(1),
  vscode: z.string().min(1).optional(),
  vscodeInsiders: z.string().min(1).optional(),
});

export const SelfBootstrapResponseSchema = z.object({
  bootstrapCode: z.string().min(1),
  expiresAt: z.string().min(1),
  brokerUrl: z.string().min(1),
  gatewayUrl: z.string().min(1),
  controlPlaneUrl: z.string().min(1),
  deepLinks: EnrollmentDeepLinksSchema,
});

export const SetupManifestArtifactSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['vsix', 'installer', 'binary']),
  os: z.enum(['all', 'macos', 'windows', 'linux']),
  arch: z.enum(['universal', 'amd64', 'arm64']),
  filename: z.string().min(1),
  available: z.boolean(),
  sizeBytes: z.number().int().min(0).nullable(),
  sha256: z.string().nullable(),
  downloadUrl: z.string().min(1),
});

export const SetupManifestResponseSchema = z.object({
  generatedAt: z.string().min(1),
  deploymentProfile: DeploymentProfileSchema,
  primaryDistributionChannel: PrimaryDistributionChannelSchema,
  channels: z.object({
    ideExtension: z.boolean(),
    desktopInstaller: z.boolean(),
    mdmKits: z.boolean(),
    browserWorkspace: z.boolean(),
    terminalAgent: z.boolean().optional(),
    pipeToShell: z.boolean(),
  }),
  extensionPublisherId: z.string().min(1),
  extensionMarketplaceUrl: z.string().nullable(),
  officialDownloadDomain: z.string().nullable(),
  hostedCloudIdeUrl: z.string().nullable(),
  brokerUrl: z.string().min(1),
  gatewayUrl: z.string().min(1),
  controlPlaneUrl: z.string().min(1),
  checksumsUrl: z.string().min(1),
  extensionVersion: z.string().trim().min(1).max(64).optional(),
  extensionBuildHash: z.string().trim().min(1).max(128).nullable().optional(),
  minClientVersion: z.string().trim().min(1).max(64).nullable().optional(),
  vsixSha256: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'vsixSha256 must be a 64-character hex SHA-256 digest')
    .nullable()
    .optional(),
  autoUpdateSupported: z.boolean().optional(),
  copilotModelHeading: z.string().min(1).nullable().optional(),
  artifacts: z.array(SetupManifestArtifactSchema),
});

export const MdmBundleModeSchema = z.enum([
  'extension_only',
  'extension_and_agent',
  'broker',
  'mtls',
  'direct_paygo',
]);

export const MdmManagedToolPolicyFileSchema = z.object({
  tool: z.enum(['claude-code', 'codex']),
  filename: z.string().min(1),
  targetPath: z.string().min(1),
  content: z.string(),
  format: z.enum(['json', 'toml']),
});

export const MdmBundleResponseSchema = z.object({
  os: z.enum(['macos', 'windows', 'linux']),
  mode: MdmBundleModeSchema,
  generatedAt: z.string().min(1),
  adminSettingsJson: z.string(),
  installScriptFilename: z.string().min(1),
  installScriptContent: z.string(),
  detectOrServiceFilename: z.string().min(1).optional(),
  detectOrServiceContent: z.string().optional(),
  managedToolPolicies: z.array(MdmManagedToolPolicyFileSchema).optional(),
  notes: z.array(z.string()),
});

// ---------------------------------------------------------------------------
// (m) Org-Wide Top Spenders Leaderboard (Workstream 6B) & Tenant Config Export/Import (6C)
// ---------------------------------------------------------------------------

export const TopSpendersQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  range: UsageTimeRangeSchema.default('mtd'),
  month: BillingMonthParamSchema,
  from: OptionalQueryDateYmdSchema,
  to: OptionalQueryDateYmdSchema,
  source: TelemetrySourceIdSchema.default('all'),
  search: z.string().trim().max(120).optional(),
  sortBy: z
    .enum(['spend_desc', 'utilization_desc', 'tokens_desc', 'requests_desc', 'name_asc'])
    .default('spend_desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const TopSpenderRowSchema = z.object({
  rank: z.number().int().min(1),
  userId: z.string().min(1),
  email: z.string(),
  displayName: z.string(),
  buId: z.string(),
  buName: z.string(),
  teamId: z.string(),
  teamName: z.string(),
  role: UserRoleSchema,
  userStatus: UserStatusSchema,
  spendUsd: z.number().min(0),
  mtdSpendUsd: z.number().min(0),
  effectiveLimitUsd: z.number().min(0),
  monthlyUncapped: z.boolean().optional(),
  utilizationPct: z.number().min(0),
  status: BudgetStatusSchema,
  requestCount: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  cacheHitRatePct: z.number().min(0),
  cacheSavingsUsd: z.number().min(0),
  topModelId: z.string().nullable(),
  topModelName: z.string().nullable(),
  avgCostPerRequestUsd: z.number().min(0),
});

export const TopSpendersResponseSchema = z.object({
  generatedAt: z.string(),
  timezone: z.string(),
  source: z.enum(['bigquery', 'sql']),
  range: UsageTimeRangeSchema,
  month: z.string().nullable(),
  scope: z.object({
    scopeType: ScopeTypeSchema,
    scopeId: z.string(),
    scopeName: z.string(),
    clamped: z.boolean().optional(),
  }),
  items: z.array(TopSpenderRowSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  totalPages: z.number().int().min(1),
  summary: z.object({
    totalSpendUsd: z.number().min(0),
    totalRequests: z.number().int().min(0),
    totalTokens: z.number().int().min(0),
    activeUsersCount: z.number().int().min(0),
  }),
});

export const TenantConfigExportSchema = z.object({
  schemaVersion: z.string().trim().min(1).max(16).default('1.0'),
  exportedAt: z.string().optional(),
  exportedBy: z.string().nullable().optional(),
  organizations: z
    .array(
      z.object({
        orgId: SlugIdSchema,
        name: z.string().trim().min(2).max(120),
        costCenter: z.string().trim().max(64).nullable().optional(),
        active: z.boolean().optional().default(true),
      }),
    )
    .max(50)
    .default([]),
  businessUnits: z
    .array(
      z.object({
        buId: SlugIdSchema,
        orgId: z.string().trim().min(1),
        name: z.string().trim().min(2).max(120),
        costCenter: z.string().trim().max(64).nullable().optional(),
        buAdminEmail: OptionalNullableEmailSchema.optional(),
        active: z.boolean().optional().default(true),
      }),
    )
    .max(200)
    .default([]),
  teams: z
    .array(
      z.object({
        teamId: SlugIdSchema,
        buId: z.string().trim().min(1),
        orgId: z.string().trim().min(1),
        name: z.string().trim().min(2).max(120),
        managerEmail: z.string().trim().email(),
        litellmTeamId: z.string().trim().max(128).nullable().optional(),
        active: z.boolean().optional().default(true),
        expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
      }),
    )
    .max(1000)
    .default([]),
  budgetPolicies: z
    .array(
      z.object({
        scopeType: ScopeTypeSchema,
        scopeId: z.string().trim().min(1).max(128),
        monthlyUsdLimit: z.number().min(0).max(10_000_000),
        monthlyUncapped: z.boolean().optional(),
        dailyUsdLimit: z.number().min(0).max(500_000).nullable().optional(),
        alertPct1: z.number().int().min(1).max(100).optional(),
        alertPct2: z.number().int().min(1).max(100).optional(),
        downgradePct: z.number().int().min(1).max(100).optional(),
        hardStopPct: z.number().int().min(1).max(100).optional(),
        downgradeMap: z.record(z.string(), z.string()).optional(),
        resetTimezone: z.string().trim().min(1).max(64).optional(),
        tpmLimit: z.number().int().min(1_000).max(100_000_000).nullable().optional(),
        rpmLimit: z.number().int().min(1).max(100_000).nullable().optional(),
        maxParallelRequests: z.number().int().min(1).max(1_000).nullable().optional(),
        allowedModelIds: z.array(SlugIdSchema).max(64).nullable().optional(),
        allowedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
        blockedMcpServers: OptionalNullableGovernanceIdentifierListSchema,
        blockedTools: OptionalNullableGovernanceIdentifierListSchema,
        maxToolSchemaEstTokens: z.number().int().min(0).max(10_000_000).nullable().optional(),
        maxInputTokensPerRequest: z.number().int().min(0).max(10_000_000).nullable().optional(),
        maxCostUsdPerRequest: z.number().min(0).max(100_000).nullable().optional(),
        enforcementMode: BudgetEnforcementModeSchema.optional(),
      }),
    )
    .max(5000)
    .default([]),
  models: z.array(CreateModelCatalogInputSchema).max(200).default([]),
  opsSettings: UpdateOpsSettingsInputSchema.optional(),
  idpConfig: UpdateIdpConfigInputSchema.optional(),
  idpGroupMappings: z.array(CreateIdpGroupMappingInputSchema).max(500).optional().default([]),
  partnerConfigs: z.array(CreatePartnerFederationInputSchema).max(100).optional().default([]),
});

export const TenantConfigImportInputSchema = z.object({
  dryRun: z.boolean().optional().default(false),
  replaceIdpGroupMappings: z.boolean().optional().default(false),
  config: TenantConfigExportSchema,
});

// ---------------------------------------------------------------------------
// (n) Wave 3: Enterprise Rate Cards, Commitments, Accounting Locks,
//     Programmatic Admin API Tokens & Quarterly Access Certification Schemas
// ---------------------------------------------------------------------------

export const StatisticalForecastSchema = z.object({
  p10EomUsd: z.number().min(0),
  p50EomUsd: z.number().min(0),
  p90EomUsd: z.number().min(0),
  exhaustionProbabilityPct: z.number().min(0).max(100),
  weekdayAvgUsd: z.number().min(0),
  weekendAvgUsd: z.number().min(0),
});

export const ModelPricingHistoryEntrySchema = z.object({
  pricingId: z.string().min(1),
  modelId: z.string().min(1),
  effectiveFrom: z.string().min(1),
  inputUsdPer1m: z.number().min(0),
  outputUsdPer1m: z.number().min(0),
  cachedInputUsdPer1m: z.number().min(0),
  thinkingOutputUsdPer1m: z.number().min(0),
  contractedDiscountPct: z.number().min(0).max(100),
  pricingCategory: z.string().min(1),
  note: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
});

export const CreateModelPricingHistoryInputSchema = z.object({
  pricingId: SlugIdSchema.optional(),
  modelId: SlugIdSchema,
  effectiveFrom: IsoDateOrDatetimeSchema.optional(),
  inputUsdPer1m: z.number().min(0).max(10_000),
  outputUsdPer1m: z.number().min(0).max(10_000),
  cachedInputUsdPer1m: z.number().min(0).max(10_000).optional().default(0),
  thinkingOutputUsdPer1m: z.number().min(0).max(10_000).optional().default(0),
  contractedDiscountPct: z.number().min(0).max(100).optional().default(0),
  pricingCategory: z.string().trim().min(1).max(64).optional().default('Standard'),
  note: z
    .union([z.literal(''), z.null(), z.string().trim().max(500)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  createdBy: z.string().trim().max(120).nullable().optional(),
});

export const InsertModelPricingHistoryInputSchema = CreateModelPricingHistoryInputSchema;

export const CommitmentTypeSchema = z.enum([
  'gcp_cud',
  'provisioned_throughput_gsu',
  'enterprise_commit',
]);

export const CommitmentPoolStatusSchema = z.enum(['active', 'expired']);

export const CommitmentPoolSchema = z.object({
  commitmentId: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().min(1),
  modelFamily: z.string().nullable(),
  commitmentType: CommitmentTypeSchema,
  monthlyCommitmentUsd: z.number().min(0),
  discountPct: z.number().min(0).max(100),
  effectiveFrom: z.string().min(1),
  effectiveTo: z.string().nullable(),
  status: CommitmentPoolStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const CreateCommitmentPoolInputSchema = z.object({
  commitmentId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(120),
  provider: z.string().trim().min(1).max(64),
  modelFamily: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  commitmentType: CommitmentTypeSchema,
  monthlyCommitmentUsd: z.number().min(0).max(100_000_000),
  discountPct: z.number().min(0).max(100).optional().default(0),
  effectiveFrom: IsoDateOrDatetimeSchema,
  effectiveTo: OptionalNullableIsoDateOrDatetimeSchema.optional(),
  status: CommitmentPoolStatusSchema.optional().default('active'),
});

export const CreateCommitmentPoolSchema = CreateCommitmentPoolInputSchema;

export const AllocationHealthSchema = z.enum(['under_utilized', 'balanced', 'constrained']);

export const PeriodChargebackCostCenterRowSchema = z.object({
  costCenter: z.string(),
  buIds: z.array(z.string()),
  buNames: z.array(z.string()),
  allocatedBudgetUsd: z.number(),
  effectiveBudgetUsd: z.number(),
  actualSpendUsd: z.number(),
  varianceUsd: z.number(),
  utilizationPct: z.number().nullable(),
  allocationHealth: AllocationHealthSchema,
  topUpsGrantedUsd: z.number().optional(),
  provisionedUsers: z.number().int().min(0).optional(),
  activeUsers: z.number().int().min(0).optional(),
  variancePct: z.number().nullable().optional(),
  paygVsSeatsSavingsUsd: z.number().nullable().optional(),
  cacheSavingsUsd: z.number().optional(),
  downgradeSavingsUsd: z.number().optional(),
});

export const BillingPeriodClosureSnapshotSchema = z.object({
  costCenters: z.array(PeriodChargebackCostCenterRowSchema),
  totalSpendUsd: z.number(),
  totalBudgetUsd: z.number(),
  totalAllocatedBudgetUsd: z.number().optional(),
  totalTopUpsGrantedUsd: z.number().optional(),
  unattributedSpendUsd: z.number().optional(),
  displayCurrency: DisplayCurrencySchema.optional(),
  exchangeRateToUsd: z.number().positive().optional(),
  periodStart: z.string().optional(),
  periodEnd: z.string().optional(),
});

export const BillingPeriodClosureStatusSchema = z.enum(['open', 'locked']);

export const BillingPeriodClosureSchema = z.object({
  billingMonth: z.string().regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM'),
  status: BillingPeriodClosureStatusSchema,
  frozenCurrency: DisplayCurrencySchema,
  frozenFxRate: z.number().positive(),
  totalSpendUsd: z.number().min(0),
  totalBudgetUsd: z.number().min(0),
  disputeNotes: z.string().nullable(),
  exportSha256: z.string().nullable(),
  lockedBy: z.string().nullable(),
  lockedAt: z.string().nullable(),
  snapshot: BillingPeriodClosureSnapshotSchema.nullable().optional(),
  updatedAt: z.string(),
});

export const UpsertBillingPeriodClosureInputSchema = z.object({
  billingMonth: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}$/, 'Must be YYYY-MM'),
  status: BillingPeriodClosureStatusSchema,
  frozenCurrency: DisplayCurrencySchema.optional(),
  frozenFxRate: z.number().positive().max(100_000).optional(),
  totalSpendUsd: z.number().min(0).max(1_000_000_000).optional(),
  totalBudgetUsd: z.number().min(0).max(1_000_000_000).optional(),
  disputeNotes: z
    .union([z.literal(''), z.null(), z.string().trim().max(4000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  exportSha256: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  lockedBy: z.string().trim().max(120).nullable().optional(),
  lockedAt: OptionalNullableIsoDatetimeSchema.optional(),
  snapshot: BillingPeriodClosureSnapshotSchema.nullable().optional(),
});

export const UpsertBillingPeriodClosureSchema = UpsertBillingPeriodClosureInputSchema;

export const AdminApiTokenStatusSchema = z.enum(['active', 'revoked']);

export const AdminApiTokenSchema = z.object({
  tokenId: z.string().min(1),
  name: z.string().min(1),
  tokenPrefix: z.string().min(4),
  role: UserRoleSchema,
  buId: z.string().nullable(),
  teamId: z.string().nullable().optional(),
  scopes: z.array(z.string()),
  ownerUserId: z.string().nullable(),
  ownerEmail: z.string().nullable().optional(),
  ownerDisplayName: z.string().nullable().optional(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  status: AdminApiTokenStatusSchema,
  createdAt: z.string(),
});

/** Recommended default PAT TTL in days when callers omit an explicit expiry. */
export const DEFAULT_PAT_MAX_TTL_DAYS = 90;
/** Hard upper bound for PAT lifetime in days. */
export const MAX_PAT_TTL_DAYS = 365;

export const CreateAdminApiTokenInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  role: UserRoleSchema,
  buId: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  teamId: z
    .union([z.literal(''), z.null(), z.string().trim().max(128)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  scopes: z
    .array(GovernanceIdentifierSchema)
    .max(50)
    .transform((arr) => Array.from(new Set(arr)))
    .optional()
    .default([]),
  expiresInDays: z.number().int().min(1).max(MAX_PAT_TTL_DAYS).nullable().optional(),
  expiresAt: OptionalNullableIsoDatetimeSchema.optional(),
});

export const CreateAdminApiTokenSchema = CreateAdminApiTokenInputSchema;

export const AccessReviewCampaignStatusSchema = z.enum([
  'open',
  'in_progress',
  'completed',
  'canceled',
]);

export const AccessReviewScopeTypeSchema = z.enum(['org', 'bu', 'team']);

export const AccessReviewItemDecisionSchema = z.enum([
  'pending',
  'certify',
  'revoke',
  'downgrade',
]);

export const AccessReviewCampaignSchema = z.object({
  reviewId: z.string().min(1),
  name: z.string().min(1),
  quarterLabel: z.string().min(1),
  scopeType: AccessReviewScopeTypeSchema,
  scopeId: z.string().min(1),
  status: AccessReviewCampaignStatusSchema,
  dueDate: z.string().nullable(),
  createdBy: z.string().min(1),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
  totalItems: z.number().int().min(0).optional(),
  pendingItems: z.number().int().min(0).optional(),
  certifiedItems: z.number().int().min(0).optional(),
  revokedItems: z.number().int().min(0).optional(),
  downgradedItems: z.number().int().min(0).optional(),
});

export const AccessReviewItemSchema = z.object({
  itemId: z.string().min(1),
  reviewId: z.string().min(1),
  userId: z.string().min(1),
  userEmail: z.string(),
  displayName: z.string(),
  buId: z.string(),
  teamId: z.string(),
  currentRole: UserRoleSchema,
  currentStatus: UserStatusSchema,
  activeKeyCount: z.number().int().min(0),
  activeDeviceCount: z.number().int().min(0),
  decision: AccessReviewItemDecisionSchema,
  newRole: UserRoleSchema.nullable(),
  reviewerEmail: z.string().nullable(),
  decisionNote: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const AccessReviewWithItemsSchema = AccessReviewCampaignSchema.extend({
  items: z.array(AccessReviewItemSchema),
});

export const CreateAccessReviewCampaignInputSchema = z.object({
  reviewId: SlugIdSchema.optional(),
  name: z.string().trim().min(2).max(160),
  quarterLabel: z.string().trim().min(2).max(32).optional(),
  scopeType: AccessReviewScopeTypeSchema.optional().default('org'),
  scopeId: z.string().trim().min(1).max(128).optional(),
  dueDate: OptionalNullableIsoDateOrDatetimeSchema.optional(),
  createdBy: z.string().trim().max(120).optional(),
});

export const CreateAccessReviewCampaignSchema = CreateAccessReviewCampaignInputSchema;

export const DecideAccessReviewItemInputSchema = z.object({
  decision: z.enum(['certify', 'revoke', 'downgrade']),
  newRole: UserRoleSchema.nullable().optional(),
  reviewerEmail: z.string().trim().email().optional(),
  decisionNote: z
    .union([z.literal(''), z.null(), z.string().trim().max(1000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

export const DecideAccessReviewItemSchema = DecideAccessReviewItemInputSchema;

export const BulkDecideAccessReviewItemsInputSchema = z.object({
  itemIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1)
    .max(500)
    .transform((arr) => Array.from(new Set(arr))),
  decision: z
    .enum([
      'certify',
      'certified',
      'revoke',
      'revoked',
      'downgrade',
      'demoted',
      'role_downgraded',
    ])
    .transform((val): 'certify' | 'revoke' | 'downgrade' => {
      if (val === 'certified' || val === 'certify') return 'certify';
      if (val === 'demoted' || val === 'downgrade' || val === 'role_downgraded') {
        return 'downgrade';
      }
      return 'revoke';
    }),
  newRole: UserRoleSchema.nullable().optional(),
  rationale: z
    .union([z.literal(''), z.null(), z.string().trim().max(1000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
  decisionNote: z
    .union([z.literal(''), z.null(), z.string().trim().max(1000)])
    .transform((val) => (val === '' ? null : val))
    .optional(),
});

export const ListAccessReviewItemsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  status: z
    .enum([
      'all',
      'pending',
      'decided',
      'certify',
      'certified',
      'revoke',
      'revoked',
      'downgrade',
      'demoted',
      'role_downgraded',
    ])
    .optional(),
  decision: z
    .enum([
      'all',
      'pending',
      'decided',
      'certify',
      'certified',
      'revoke',
      'revoked',
      'downgrade',
      'demoted',
      'role_downgraded',
    ])
    .optional(),
  search: z.string().trim().max(128).optional(),
  q: z.string().trim().max(128).optional(),
});

// ---------------------------------------------------------------------------
// Live Cap-Status Monitor Schemas (`GET /api/v1/budgets/cap-status`)
// ---------------------------------------------------------------------------

export const LiveCapUserEntrySchema = z.object({
  userId: z.string().min(1),
  email: z.string(),
  displayName: z.string(),
  role: UserRoleSchema,
  buId: z.string(),
  buName: z.string(),
  teamId: z.string(),
  teamName: z.string(),
  status: BudgetStatusSchema,
  effectiveStatus: BudgetStatusSchema,
  limitingScope: EnforcementScopeSchema.nullable(),
  dailySpendUsd: z.number().min(0),
  dailyInflightUsd: z.number().min(0),
  dailyLimitUsd: z.number().min(0).nullable(),
  dailyUtilizationPct: z.number().min(0).nullable(),
  monthlySpendUsd: z.number().min(0),
  monthlyLimitUsd: z.number().min(0),
  monthlyUncapped: z.boolean(),
  monthlyUtilizationPct: z.number().min(0),
  activeTopupUsd: z.number().min(0),
  topupExpiresAt: z.string().nullable(),
  lastBlockAt: z.string().nullable(),
  lastBlockErrorCode: z.string().nullable(),
  lastBlockScope: z.string().nullable(),
  lastBlockCategory: BlockCategorySchema.nullable(),
  lastBlockReason: z.string().nullable(),
  pendingRequestId: z.string().nullable(),
  pendingRequestedUsd: z.number().positive().nullable(),
  limitingScopeName: z.string().nullable().optional(),
  limitingScopePct: z.number().min(0).nullable().optional(),
  personalUtilizationPct: z.number().min(0).nullable().optional(),
  personalStatus: BudgetStatusSchema.optional(),
});

export const LiveCapPoolEntrySchema = z.object({
  scopeType: z.enum(['org', 'bu', 'team']),
  scopeId: z.string().min(1),
  scopeName: z.string(),
  parentName: z.string().nullable(),
  status: BudgetStatusSchema,
  monthlySpendUsd: z.number().min(0),
  inflightUsd: z.number().min(0),
  effectiveLimitUsd: z.number().min(0),
  monthlyUncapped: z.boolean(),
  utilizationPct: z.number().min(0),
  activeTopupUsd: z.number().min(0),
  topupExpiresAt: z.string().nullable(),
  affectedUserCount: z.number().int().min(0),
  memberCount: z.number().int().min(0).optional(),
  pendingRequestId: z.string().nullable(),
  pendingRequestedUsd: z.number().positive().nullable(),
});

export const LiveCapStatusCountsSchema = z.object({
  blockedUsers: z.number().int().min(0),
  downgradedUsers: z.number().int().min(0),
  nearCapUsers: z.number().int().min(0),
  constrainedPools: z.number().int().min(0),
  pendingRequests: z.number().int().min(0),
  totalActiveUsers: z.number().int().min(0),
  personalNearCapCount: z.number().int().min(0).optional(),
  personalDowngradedCount: z.number().int().min(0).optional(),
  personalAtCapCount: z.number().int().min(0).optional(),
  sharedPoolsNearCapCount: z.number().int().min(0).optional(),
  sharedPoolsDowngradedCount: z.number().int().min(0).optional(),
  sharedPoolsAtCapCount: z.number().int().min(0).optional(),
});

export const LiveCapStatusResponseSchema = z.object({
  updatedAt: z.string(),
  counts: LiveCapStatusCountsSchema,
  users: z.array(LiveCapUserEntrySchema),
  pools: z.array(LiveCapPoolEntrySchema),
  sharedPools: z.array(LiveCapPoolEntrySchema).optional(),
});
