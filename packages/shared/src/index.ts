import { z } from 'zod';
import {
  EvalOverviewResponseSchema as BaseEvalOverviewResponseSchema,
  EvalRunDetailSchema as BaseEvalRunDetailSchema,
  EvalTrialSchema as BaseEvalTrialSchema,
} from './evals.js';
import { DEFAULT_OPS_SETTINGS as BASE_DEFAULT_OPS_SETTINGS } from './pricing.js';
import { DEFAULT_EXTENSION_PUBLISHER_ID, DEFAULT_LAPTOP_SAFETY_POLICY } from './schemas.js';
import type {
  CodexReasoningEffort,
  DeploymentProfile,
  DisplayCurrency,
  LaptopSafetyPolicy,
  ModelArmorToolResultPiAction,
  OpsSettings,
  PrimaryDistributionChannel,
} from './types.js';

export * from './types.js';
export * from './brand.js';
export * from './blockReason.js';
export * from './memberAllowance.js';
export * from './rbac.js';
export * from './currency.js';
export * from './home.js';
export * from './inbox.js';
export * from './monthSummary.js';
export * from './budgetLimits.js';
export * from './adminChanges.js';
export * from './series.js';
export * from './labels.js';
export * from './findings/index.js';
export {
  MICRO_USD,
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD,
  DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD,
  DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER,
  DEFAULT_DOWNGRADE_MAP,
  DEPRECATED_LEGACY_MODEL_IDS,
  MODEL_ALIAS_MAP,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_MODEL_PRICING_MAP,
  DEFAULT_1P_MODEL_CATALOG,
  DEFAULT_1P_GEMINI_MODELS,
  CORE_1P_GEMINI_MODEL_IDS,
  usdToMicroUsd,
  microUsdToUsd,
  resolveModelAlias,
  isCatalogModelPriced,
  getDefaultModelPricing,
  isFirstPartyModel,
  pickCheapestEconomyModel,
  resolveDowngradeModel,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeCostMicroUsd,
  computeActiveTopupUsd,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  computeBudgetStatus,
  formatUsd,
  computeThroughputRates,
  computeActivityHeatmapAndStreaks,
  computeOhlcCandles,
  parseWifOrCloudIdentityPrincipal,
  DEFAULT_GEMINI_CACHE_WRITE_PRICING,
} from './pricing.js';
export * from './schemas.js';
export * from './modelEffort.js';
export * from './modelLimits.js';
export * from './modelSort.js';
export * from './modelVisibility.js';
export * from './finopsEngine.js';
export * from './toolAnalyticsEngine.js';
export * from './evals.js';
export const EvalTrialSchema = BaseEvalTrialSchema.extend({
  /** True when the saved trial has a non-empty diff. */
  hasDiff: z.boolean().optional(),
  /** True when the saved diff contains file-level diff headers. */
  hasFiles: z.boolean().optional(),
  /** True when a non-empty diff was omitted from a lightweight list payload. */
  diffOmitted: z.boolean().optional(),
  /** True when the full diff, output text, and requested turns are included. */
  payloadLoaded: z.boolean().optional(),
});
export type EvalTrial = z.infer<typeof EvalTrialSchema>;

export const EvalRunDetailSchema = BaseEvalRunDetailSchema.extend({
  trials: z.array(EvalTrialSchema),
  /** True when trial payloads were omitted and should be fetched on demand. */
  isLightweight: z.boolean().optional(),
});
export type EvalRunDetail = z.infer<typeof EvalRunDetailSchema>;

export const EvalOverviewResponseSchema = BaseEvalOverviewResponseSchema.extend({
  latestRunDetail: EvalRunDetailSchema.nullable(),
});
export type EvalOverviewResponse = z.infer<typeof EvalOverviewResponseSchema>;
export * from './evalRanking.js';
export * from './evalInsights.js';

export const DEFAULT_OPS_SETTINGS: Omit<OpsSettings, 'updatedAt'> & {
  modelArmorToolResultPiAction: ModelArmorToolResultPiAction;
  defaultDowngradeModelId: string | null;
  defaultFallbackModelIds: string[];
  allowPhase1StaticKeys: boolean;
  allowManagedVaultApiKeys: boolean;
  allowPrivateVpcEndpoints: boolean;
  allowedPrivateEndpointHosts: string[];
  deploymentProfile: DeploymentProfile;
  zeroExposureBrokerEnabled: boolean;
  brokerAccessTokenTtlSeconds: number;
  brokerRefreshTokenTtlDays: number;
  maxDevicesPerUser: number;
  enforceAntigravityClientOnly: boolean;
  requireCitizenIdDedup: boolean;
  distIdeExtensionEnabled: boolean;
  distDesktopInstallerEnabled: boolean;
  distMdmKitsEnabled: boolean;
  distBrowserWorkspaceEnabled: boolean;
  distTerminalAgentEnabled: boolean;
  allowPipeToShellInstallers: boolean;
  primaryDistributionChannel: PrimaryDistributionChannel;
  extensionPublisherId: string;
  extensionMarketplaceUrl: string | null;
  officialDownloadDomain: string | null;
  hostedCloudIdeUrl: string | null;
  displayCurrency: DisplayCurrency;
  exchangeRateToUsd: number;
  allowOrgAdminSelfApproval: boolean;
  evalDefaultMaxBudgetUsd: number;
  evalHardMaxBudgetUsd: number;
  laptopSafetyPolicy: LaptopSafetyPolicy;
  copilotEnabled: boolean;
  copilotDefaultModelId: string | null;
  copilotSmallTaskModelId: string | null;
  claudeCodeEnabled: boolean;
  claudeCodeDefaultModelId: string | null;
  claudeCodeSmallTaskModelId: string | null;
  claudeCodeOpusModelId: string | null;
  claudeCodeSonnetModelId: string | null;
  claudeCodeDisableNonessentialTraffic: boolean;
  codexEnabled: boolean;
  codexDefaultModelId: string | null;
  codexReasoningEffort: CodexReasoningEffort | null;
} = {
  ...BASE_DEFAULT_OPS_SETTINGS,
  modelArmorToolResultPiAction: 'leave_out',
  defaultDowngradeModelId: null,
  defaultFallbackModelIds: [],
  allowPhase1StaticKeys: false,
  allowManagedVaultApiKeys: true,
  allowPrivateVpcEndpoints: false,
  allowedPrivateEndpointHosts: [],
  deploymentProfile: 'enterprise',
  zeroExposureBrokerEnabled: true,
  brokerAccessTokenTtlSeconds: 900,
  brokerRefreshTokenTtlDays: 14,
  maxDevicesPerUser: 2,
  enforceAntigravityClientOnly: false,
  requireCitizenIdDedup: false,
  distIdeExtensionEnabled: true,
  distDesktopInstallerEnabled: false,
  distMdmKitsEnabled: true,
  distBrowserWorkspaceEnabled: false,
  distTerminalAgentEnabled: false,
  allowPipeToShellInstallers: false,
  primaryDistributionChannel: 'ide_extension',
  extensionPublisherId: DEFAULT_EXTENSION_PUBLISHER_ID,
  extensionMarketplaceUrl: null,
  officialDownloadDomain: null,
  hostedCloudIdeUrl: null,
  displayCurrency: 'USD',
  exchangeRateToUsd: 1,
  allowOrgAdminSelfApproval: true,
  evalDefaultMaxBudgetUsd: 10.0,
  evalHardMaxBudgetUsd: 25.0,
  laptopSafetyPolicy: DEFAULT_LAPTOP_SAFETY_POLICY,
  copilotEnabled: true,
  copilotDefaultModelId: null,
  copilotSmallTaskModelId: 'gemini-4-hydrogen',
  claudeCodeEnabled: false,
  claudeCodeDefaultModelId: null,
  claudeCodeSmallTaskModelId: null,
  claudeCodeOpusModelId: null,
  claudeCodeSonnetModelId: null,
  claudeCodeDisableNonessentialTraffic: false,
  codexEnabled: false,
  codexDefaultModelId: null,
  codexReasoningEffort: null,
};
