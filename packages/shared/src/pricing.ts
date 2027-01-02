/**
 * Canonical Vertex AI Model Garden pricing catalog, micro-USD budget math,
 * alias resolution, and status calculation helpers.
 *
 * Kept strictly aligned with `gateway/callbacks.py` and `gateway/config.yaml`
 * so Python LiteLLM hooks and the TypeScript Control Plane compute identical
 * integer micro-USD charges ($1.00 = 1,000,000 micro-USD).
 */

import {
  DEFAULT_USER_DAILY_USD_LIMIT,
  DEFAULT_USER_MONTHLY_USD_LIMIT,
  NO_DOWNGRADE_SENTINEL,
} from './memberAllowance.js';
import type {
  ActivityEngagementSummary,
  ActivityHeatmapDay,
  BudgetPolicy,
  BudgetStatus,
  CostBreakdown,
  CostCalculationInput,
  DirectAuthMethod,
  ModelCatalogEntry,
  OhlcCandle,
  OpsSettings,
} from './types.js';

export const MICRO_USD = 1_000_000;

export const DEFAULT_BUDGET_THRESHOLDS = {
  alertPct1: 70,
  alertPct2: 85,
  downgradePct: 90,
  hardStopPct: 100,
} as const;

/** Canonical default hourly single-user USD threshold that flags a runaway agentic loop. */
export const DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD = 15;

/** Canonical default hourly single-user request count threshold that flags a runaway agentic loop. */
export const DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD = 30;

/** Safe default max concurrent in-flight inference requests per user when no scope cap is configured. */
export const DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER = 6;

/** Default 90% auto-downgrade map (matches `db/schema.sql` & `gateway/callbacks.py`). */
export const DEFAULT_DOWNGRADE_MAP: Record<string, string> = {
  'gemini-4-argon': 'gemini-4-hydrogen',
  'gemini-4-carbon': 'gemini-4-hydrogen',
  'gemini-4-neon': 'gemini-4-hydrogen',
  'claude-fable-5-2': 'gemini-4-hydrogen',
  'claude-opus-5-5': 'gemini-4-hydrogen',
  'claude-sonnet-5-5': 'gemini-4-hydrogen',
  'gpt-6.3-astra': 'gemini-4-hydrogen',
  'gpt-6.2-sol': 'gemini-4-hydrogen',
  'grok-4.7': 'gemini-4-hydrogen',
};

/** Deprecated legacy model IDs automatically pruned from `model_catalog` during bootstrap. */
export const DEPRECATED_LEGACY_MODEL_IDS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3.8-flash',
  'gpt-6-2-astra',
] as const;

/** Antigravity thinking-tier, shorthand & legacy backwards-compatibility aliases (matches `gateway/config.yaml`). */
export const MODEL_ALIAS_MAP: Record<string, string> = {
  // Gemini 4 & Gemini Helium effort suffixes (-low / -medium / -high / -xhigh)
  'gemini-4-hydrogen-low': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-medium': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-high': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-xhigh': 'gemini-4-hydrogen',
  'gemini-helium-low': 'gemini-helium',
  'gemini-helium-medium': 'gemini-helium',
  'gemini-helium-high': 'gemini-helium',
  'gemini-helium-xhigh': 'gemini-helium',
  'gemini-4-helium': 'gemini-helium',
  'gemini-4-helium-low': 'gemini-helium',
  'gemini-4-helium-medium': 'gemini-helium',
  'gemini-4-helium-high': 'gemini-helium',
  'gemini-4-helium-xhigh': 'gemini-helium',
  'gemini-4-neon-low': 'gemini-4-neon',
  'gemini-4-neon-medium': 'gemini-4-neon',
  'gemini-4-neon-high': 'gemini-4-neon',
  'gemini-4-neon-xhigh': 'gemini-4-neon',
  'gemini-4-carbon-low': 'gemini-4-carbon',
  'gemini-4-carbon-medium': 'gemini-4-carbon',
  'gemini-4-carbon-high': 'gemini-4-carbon',
  'gemini-4-carbon-xhigh': 'gemini-4-carbon',
  'gemini-4-argon-low': 'gemini-4-argon',
  'gemini-4-argon-medium': 'gemini-4-argon',
  'gemini-4-argon-high': 'gemini-4-argon',
  'gemini-4-argon-xhigh': 'gemini-4-argon',

  // Backwards-compatible legacy Gemini 2.5 / 3.x aliases -> Gemini 4
  'gemini-3.8-flash': 'gemini-4-hydrogen',
  'gemini-3.8-flash-low': 'gemini-4-hydrogen',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-low': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-medium': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-high': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-preview': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-preview-low': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-preview-medium': 'gemini-4-hydrogen',
  'gemini-3.1-flash-lite-preview-high': 'gemini-4-hydrogen',
  'gemini-2.5-flash': 'gemini-4-hydrogen',
  'gemini-2.5-flash-low': 'gemini-4-hydrogen',
  'gemini-2.5-flash-medium': 'gemini-4-hydrogen',
  'gemini-2.5-flash-high': 'gemini-4-hydrogen',
  'gemini-2.5-flash-lite': 'gemini-4-hydrogen',
  'gemini-2.5-flash-lite-low': 'gemini-4-hydrogen',
  'gemini-2.5-flash-lite-medium': 'gemini-4-hydrogen',
  'gemini-2.5-flash-lite-high': 'gemini-4-hydrogen',
  'gemini-3.1-pro-preview': 'gemini-4-neon',
  'gemini-3.1-pro-preview-low': 'gemini-4-neon',
  'gemini-3.1-pro-preview-medium': 'gemini-4-neon',
  'gemini-3.1-pro-preview-high': 'gemini-4-neon',
  'gemini-2.5-pro': 'gemini-4-neon',
  'gemini-2.5-pro-low': 'gemini-4-neon',
  'gemini-2.5-pro-medium': 'gemini-4-neon',
  'gemini-2.5-pro-high': 'gemini-4-neon',

  // 3P shorthands & legacy IDs
  'gpt-6-2-astra': 'gpt-6.3-astra',
  'gpt-6.2-astra': 'gpt-6.3-astra',
  'grok-4-7': 'grok-4.7',
  'fable-5-2': 'claude-fable-5-2',
  'opus-5-5': 'claude-opus-5-5',
  'claude-opus-5-5-thinking': 'claude-opus-5-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
  'haiku-5-5': 'claude-haiku-5-5',

  // Antigravity internal route & placeholder model aliases (canonicalized to Vertex AI PAYG Gemini 4 SKUs)
  'gemini-flash-worker-agy': 'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-g1-pro': 'gemini-4-argon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  model_placeholder_m669: 'gemini-4-hydrogen',
  model_placeholder_m525: 'gemini-4-hydrogen',
  model_placeholder_m526: 'gemini-4-hydrogen',
  model_placeholder_m527: 'gemini-4-hydrogen',
  model_placeholder_m528: 'gemini-4-hydrogen',
  model_placeholder_m537: 'gemini-4-neon',
  model_placeholder_m532: 'gemini-4-neon',
  model_placeholder_m533: 'gemini-4-neon',
  model_placeholder_m534: 'gemini-4-neon',
  model_placeholder_m535: 'gemini-4-neon',
  model_placeholder_m667: 'gemini-4-carbon',
  model_placeholder_m427: 'gemini-4-carbon',
  model_placeholder_m437: 'gemini-4-carbon',
  model_placeholder_m438: 'gemini-4-carbon',
  model_placeholder_m668: 'gemini-4-argon',
  model_placeholder_m681: 'gemini-4-argon',
  model_placeholder_m417: 'gemini-4-argon',
  model_placeholder_m418: 'gemini-4-argon',
  model_placeholder_m419: 'gemini-4-argon',
};

/**
 * Default Gemini 4 cache-write pricing effective 12 January 2027 (UTC).
 * Models omitted here (`gemini-4-carbon`, `gemini-4-argon`) have no published cache-write rate.
 */
export const DEFAULT_GEMINI_CACHE_WRITE_PRICING: Readonly<
  Record<string, { cacheWriteUsdPer1m: number; cacheWriteEffectiveAt: string }>
> = {
  'gemini-4-neon': {
    cacheWriteUsdPer1m: 3.75,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
  },
  'gemini-4-hydrogen': {
    cacheWriteUsdPer1m: 1.875,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
  },
  'gemini-helium': {
    cacheWriteUsdPer1m: 1.875,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
  },
};

/**
 * Canonical 12-model Model Garden catalog & pricing table (verified December 2026 global USD per 1M tokens).
 * Ops teams can edit rates, add models, or toggle availability live via Control Plane CRUD.
 */
export const DEFAULT_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 1.50,
    outputUsdPer1m: 7.50,
    cachedInputUsdPer1m: 0.075,
    cacheWriteUsdPer1m: 1.875,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
    thinkingOutputUsdPer1m: 7.50,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'gemini-helium',
    displayName: 'Gemini Helium',
    provider: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 1.50,
    outputUsdPer1m: 7.50,
    cachedInputUsdPer1m: 0.075,
    cacheWriteUsdPer1m: 1.875,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
    thinkingOutputUsdPer1m: 7.50,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 3.00,
    outputUsdPer1m: 15.00,
    cachedInputUsdPer1m: 0.15,
    cacheWriteUsdPer1m: 3.75,
    cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
    thinkingOutputUsdPer1m: 15.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    provider: 'google',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 4.00,
    outputUsdPer1m: 20.00,
    cachedInputUsdPer1m: 0.20,
    cacheWriteUsdPer1m: null,
    cacheWriteEffectiveAt: null,
    thinkingOutputUsdPer1m: 20.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'gemini-4-argon',
    displayName: 'Gemini 4 Argon',
    provider: 'google',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 4.00,
    outputUsdPer1m: 20.00,
    cachedInputUsdPer1m: 0.20,
    cacheWriteUsdPer1m: null,
    cacheWriteEffectiveAt: null,
    thinkingOutputUsdPer1m: 20.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'claude-haiku-5-5',
    displayName: 'Claude Haiku 5.5',
    provider: 'anthropic',
    tier: 'flash_lite',
    enabled: true,
    inputUsdPer1m: 0.10,
    outputUsdPer1m: 0.50,
    cachedInputUsdPer1m: 0.01,
    thinkingOutputUsdPer1m: 0.50,
    longContextThreshold: 100_000,
    longContextMultiplier: 5.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 2.00,
    outputUsdPer1m: 10.00,
    cachedInputUsdPer1m: 0.10,
    thinkingOutputUsdPer1m: 10.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    provider: 'anthropic',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 4.00,
    outputUsdPer1m: 20.00,
    cachedInputUsdPer1m: 0.20,
    thinkingOutputUsdPer1m: 20.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'claude-fable-5-2',
    displayName: 'Claude Fable 5.2',
    provider: 'anthropic',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 8.00,
    outputUsdPer1m: 40.00,
    cachedInputUsdPer1m: 0.20,
    thinkingOutputUsdPer1m: 40.00,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    provider: 'openai',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 2.00,
    outputUsdPer1m: 10.00,
    cachedInputUsdPer1m: 0.10,
    thinkingOutputUsdPer1m: 10.00,
    longContextThreshold: 272_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    provider: 'openai',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 8.00,
    outputUsdPer1m: 40.00,
    cachedInputUsdPer1m: 0.40,
    thinkingOutputUsdPer1m: 40.00,
    longContextThreshold: 272_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
  {
    modelId: 'grok-4.7',
    displayName: 'Grok 4.7',
    provider: 'xai',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 2.00,
    outputUsdPer1m: 6.00,
    cachedInputUsdPer1m: 0.50,
    thinkingOutputUsdPer1m: 6.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-4-hydrogen',
  },
] as const;

export const DEFAULT_MODEL_PRICING_MAP: Record<string, ModelCatalogEntry> = Object.fromEntries(
  DEFAULT_MODEL_CATALOG.map((entry) => [entry.modelId, entry]),
);

/**
 * Clean 1P-only Google Gemini subset of `DEFAULT_MODEL_CATALOG` for Day-0 bootstrap seeding.
 * Prevents pre-seeding disabled/untested 3P draft rows while keeping `DEFAULT_MODEL_CATALOG`
 * intact for canonical reference pricing lookups and backwards-compatible tests.
 */
export const DEFAULT_1P_MODEL_CATALOG: readonly ModelCatalogEntry[] =
  DEFAULT_MODEL_CATALOG.filter((entry) => entry.provider === 'google');

/** Alias for `DEFAULT_1P_MODEL_CATALOG` (Day-0 1P Google Gemini seed models). */
export const DEFAULT_1P_GEMINI_MODELS: readonly ModelCatalogEntry[] = DEFAULT_1P_MODEL_CATALOG;

/** Canonical Day-0 1P Google Gemini model IDs. */
export const CORE_1P_GEMINI_MODEL_IDS: readonly string[] = DEFAULT_1P_MODEL_CATALOG.map(
  (entry) => entry.modelId,
);

const FALLBACK_PRICING: Pick<
  ModelCatalogEntry,
  | 'inputUsdPer1m'
  | 'outputUsdPer1m'
  | 'cachedInputUsdPer1m'
  | 'thinkingOutputUsdPer1m'
  | 'longContextThreshold'
  | 'longContextMultiplier'
> = {
  inputUsdPer1m: 2.00,
  outputUsdPer1m: 10.00,
  cachedInputUsdPer1m: 0.20,
  thinkingOutputUsdPer1m: 10.00,
  longContextThreshold: 200_000,
  longContextMultiplier: 1.0,
};

export const DEFAULT_OPS_SETTINGS: Omit<OpsSettings, 'updatedAt'> = {
  modelArmorMode: 'enforce_mask',
  modelArmorTemplateId: 'agy-enterprise-sdp-template',
  failClosedOnRedisError: true,
  slackWebhookUrl: null,
  teamsWebhookUrl: null,
  alertEmailRecipients: [],
  defaultResetTimezone: 'UTC',
  gatewayPublicHost: 'https://gateway.example.com',
  controlPlaneHost: 'https://portal.example.com',
  promptAuditRetentionDays: 90,
  autoDowngradeEnabled: true,
  defaultDowngradeModelId: null,
  allowPhase1StaticKeys: false,
  allowManagedVaultApiKeys: true,
  allowPrivateVpcEndpoints: false,
  allowedPrivateEndpointHosts: [],
  defaultUserMonthlyUsdLimit: DEFAULT_USER_MONTHLY_USD_LIMIT,
  defaultUserDailyUsdLimit: DEFAULT_USER_DAILY_USD_LIMIT,
  seatBenchmarkUsdPerUser: 30,
  cacheTargetPct: 70,
  runawayHourlyUsdThreshold: DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD,
  runawayHourlyReqThreshold: DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD,
  bqBillingExportTable: null,
  bqAgyVertexDirectTable: null,
  bqAgyVertexAuditTable: null,
  displayCurrency: 'USD',
  exchangeRateToUsd: 1,
  allowOrgAdminSelfApproval: true,
  distTerminalAgentEnabled: false,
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
  updatedBy: 'system-seed',
};

export function usdToMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICRO_USD);
}

export function microUsdToUsd(microUsd: number): number {
  if (!Number.isFinite(microUsd)) return 0;
  return Number((microUsd / MICRO_USD).toFixed(6));
}

export function resolveModelAlias(modelId: string): string {
  let normalized = modelId.trim();
  // Strip Vertex AI full publisher resource path if present:
  // e.g. projects/.../locations/.../publishers/google/models/gemini-4-neon
  const pubIdx = normalized.lastIndexOf('/models/');
  if (pubIdx !== -1) {
    normalized = normalized.slice(pubIdx + '/models/'.length);
  }
  // Strip version suffixes like `@default` or `@001`
  normalized = normalized.replace(/@[a-z0-9._-]+$/i, '');
  normalized = normalized.replace(
    /^(?:(?:vertex_ai|gemini|models|google|openai_compatible|openai|anthropic|xai|meta|mistralai|mistral|deepseek-ai|deepseek|azure|qwen|bedrock|groq|together_ai|together|openrouter|ai21|zai-org|zai|writer|moonshotai|moonshot|minimaxai|minimax)\/)+/i,
    '',
  );
  return MODEL_ALIAS_MAP[normalized] ?? MODEL_ALIAS_MAP[normalized.toLowerCase()] ?? normalized;
}

export function isCatalogModelPriced(
  modelId: string,
  catalogById?: Map<string, ModelCatalogEntry>,
): boolean {
  const resolved = resolveModelAlias(modelId);
  if (catalogById?.has(resolved)) return true;
  return Boolean(DEFAULT_MODEL_PRICING_MAP[resolved]);
}

export function getDefaultModelPricing(modelId: string): ModelCatalogEntry | undefined {
  const resolved = resolveModelAlias(modelId);
  return DEFAULT_MODEL_PRICING_MAP[resolved];
}

export function isFirstPartyModel(modelIdOrProvider: string): boolean {
  const lower = modelIdOrProvider.toLowerCase();
  if (lower === 'google') return true;
  const entry = getDefaultModelPricing(modelIdOrProvider);
  if (entry) return entry.provider === 'google';
  return lower.includes('gemini');
}

const MODEL_TIER_RANK: Record<ModelCatalogEntry['tier'], number> = {
  flash_lite: 0,
  flash: 1,
  pro: 2,
  frontier: 3,
};

/**
 * Dynamically picks the cheapest enabled, active (`!draft`, `!pilot`, `!deprecated`,
 * not failed/drifted) `flash_lite`/`flash` model from `models` that is strictly cheaper
 * than `sourceModel`. Falls back to the cheapest enabled active model of any tier strictly
 * cheaper than `sourceModel`, or `null` if no eligible cheaper target exists.
 */
export function pickCheapestEconomyModel(
  models: readonly ModelCatalogEntry[],
  sourceModel?: { modelId?: string; outputUsdPer1m?: number; inputUsdPer1m?: number } | null,
): ModelCatalogEntry | null {
  if (!Array.isArray(models) || models.length === 0) return null;

  const sourceModelId = sourceModel?.modelId?.trim() || undefined;
  const resolvedSourceId = sourceModelId ? resolveModelAlias(sourceModelId) : undefined;
  const catalogSource = resolvedSourceId
    ? models.find(
        (m) => m.modelId === sourceModelId || resolveModelAlias(m.modelId) === resolvedSourceId,
      )
    : undefined;
  const defaultSource =
    !catalogSource && resolvedSourceId ? getDefaultModelPricing(resolvedSourceId) : undefined;

  const srcOutput =
    typeof sourceModel?.outputUsdPer1m === 'number' && Number.isFinite(sourceModel.outputUsdPer1m)
      ? sourceModel.outputUsdPer1m
      : catalogSource?.outputUsdPer1m ?? defaultSource?.outputUsdPer1m;
  const srcInput =
    typeof sourceModel?.inputUsdPer1m === 'number' && Number.isFinite(sourceModel.inputUsdPer1m)
      ? sourceModel.inputUsdPer1m
      : catalogSource?.inputUsdPer1m ?? defaultSource?.inputUsdPer1m;

  const hasSrcOutput = typeof srcOutput === 'number' && Number.isFinite(srcOutput);
  const hasSrcInput = typeof srcInput === 'number' && Number.isFinite(srcInput);

  const eligible = models.filter((m) => {
    if (!m.enabled) return false;
    if ((m.lifecycleStatus ?? 'active') !== 'active') return false;
    if (m.lastLiveTestStatus === 'failed') return false;
    if (
      m.routeSyncStatus === 'drift_missing_in_gateway' ||
      m.routeSyncStatus === 'draft_not_routed'
    ) {
      return false;
    }
    if (resolvedSourceId) {
      if (m.modelId === sourceModelId || resolveModelAlias(m.modelId) === resolvedSourceId) {
        return false;
      }
    }
    if (hasSrcOutput && hasSrcInput) {
      const cheaperPrimary =
        m.outputUsdPer1m < srcOutput ||
        (m.outputUsdPer1m === srcOutput && m.inputUsdPer1m < srcInput);
      const cheaperTotal = m.outputUsdPer1m + m.inputUsdPer1m < srcOutput + srcInput;
      return cheaperPrimary && cheaperTotal;
    }
    if (hasSrcOutput) {
      return m.outputUsdPer1m < srcOutput;
    }
    if (hasSrcInput) {
      return m.inputUsdPer1m < srcInput;
    }
    return true;
  });

  if (eligible.length === 0) return null;

  const compareCheapest = (a: ModelCatalogEntry, b: ModelCatalogEntry): number => {
    if (a.outputUsdPer1m !== b.outputUsdPer1m) return a.outputUsdPer1m - b.outputUsdPer1m;
    if (a.inputUsdPer1m !== b.inputUsdPer1m) return a.inputUsdPer1m - b.inputUsdPer1m;
    const tierDiff = MODEL_TIER_RANK[a.tier] - MODEL_TIER_RANK[b.tier];
    if (tierDiff !== 0) return tierDiff;
    return a.modelId.localeCompare(b.modelId);
  };

  const economyTier = eligible.filter((m) => m.tier === 'flash_lite' || m.tier === 'flash');
  if (economyTier.length > 0) {
    return [...economyTier].sort(compareCheapest)[0];
  }
  return [...eligible].sort(compareCheapest)[0];
}

export function resolveDowngradeModel(
  modelId: string,
  customDowngradeMap?: Record<string, string>,
  catalog?: readonly ModelCatalogEntry[],
): string | null {
  const resolved = resolveModelAlias(modelId);
  if (customDowngradeMap && customDowngradeMap[resolved]) {
    const target = customDowngradeMap[resolved];
    if (target === NO_DOWNGRADE_SENTINEL) return null;
    return target !== resolved ? target : null;
  }
  if (catalog) {
    const found = catalog.find((m) => m.modelId === resolved);
    if (found) {
      if (found.downgradeTargetModelId === NO_DOWNGRADE_SENTINEL) return null;
      return found.downgradeTargetModelId && found.downgradeTargetModelId !== resolved
        ? found.downgradeTargetModelId
        : null;
    }
  }
  const fallback = DEFAULT_DOWNGRADE_MAP[resolved];
  return fallback && fallback !== resolved ? fallback : null;
}

/**
 * Computes exact integer micro-USD cost and prompt cache savings for an inference call.
 *
 * Algebra note:
 *   USD = tokens * usdPer1m / 1_000_000
 *   microUSD = USD * 1_000_000 = tokens * usdPer1m
 * Computing directly in micro-USD avoids unnecessary division/re-multiplication rounding drift.
 */
export function computeCostBreakdown(input: CostCalculationInput): CostBreakdown {
  const resolvedModelId = resolveModelAlias(input.modelId);
  const catalogPricing = input.pricingEntry ?? DEFAULT_MODEL_PRICING_MAP[resolvedModelId];
  const hasFallbackPricing = !catalogPricing;
  const pricing = catalogPricing ?? FALLBACK_PRICING;

  const inputTokens = Math.max(0, Math.floor(input.inputTokens || 0));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens || 0));
  const cachedTokens = Math.min(inputTokens, Math.max(0, Math.floor(input.cachedTokens ?? 0)));
  const thinkingTokens = Math.max(0, Math.floor(input.thinkingTokens ?? 0));

  const billableInputTokens = Math.max(inputTokens - cachedTokens, 0);
  const longContextApplied =
    pricing.longContextThreshold > 0 &&
    inputTokens > pricing.longContextThreshold &&
    pricing.longContextMultiplier > 1.0;
  const multiplier = longContextApplied ? pricing.longContextMultiplier : 1.0;

  const thinkingRate =
    pricing.thinkingOutputUsdPer1m > 0 ? pricing.thinkingOutputUsdPer1m : pricing.outputUsdPer1m;

  const inputCostMicroUsd = Math.round(billableInputTokens * pricing.inputUsdPer1m * multiplier);
  const cachedInputCostMicroUsd = Math.round(
    cachedTokens * pricing.cachedInputUsdPer1m * multiplier,
  );
  const outputCostMicroUsd = Math.round(outputTokens * pricing.outputUsdPer1m * multiplier);
  const thinkingCostMicroUsd = Math.round(thinkingTokens * thinkingRate * multiplier);
  const costMicroUsd =
    inputCostMicroUsd + cachedInputCostMicroUsd + outputCostMicroUsd + thinkingCostMicroUsd;

  const cacheSavingsMicroUsd = Math.round(
    cachedTokens *
      Math.max((pricing.inputUsdPer1m - pricing.cachedInputUsdPer1m) * multiplier, 0),
  );

  return {
    modelId: input.modelId,
    resolvedModelId,
    billableInputTokens,
    cachedInputTokens: cachedTokens,
    outputTokens,
    thinkingTokens,
    inputCostMicroUsd,
    inputCostUsd: microUsdToUsd(inputCostMicroUsd),
    cachedInputCostMicroUsd,
    cachedInputCostUsd: microUsdToUsd(cachedInputCostMicroUsd),
    outputCostMicroUsd,
    outputCostUsd: microUsdToUsd(outputCostMicroUsd),
    thinkingCostMicroUsd,
    thinkingCostUsd: microUsdToUsd(thinkingCostMicroUsd),
    costMicroUsd,
    costUsd: microUsdToUsd(costMicroUsd),
    cacheSavingsMicroUsd,
    cacheSavingsUsd: microUsdToUsd(cacheSavingsMicroUsd),
    longContextApplied,
    multiplier,
    hasFallbackPricing,
  };
}

/**
 * Computes counterfactual USD savings generated when 90% auto-downgrade serves a request on a cheaper
 * economy model (`servedModel`) instead of the originally requested Pro/Frontier model (`requestedModel`).
 */
export function computeDowngradeSavingsMicroUsd(params: {
  requestedModel: string;
  servedModel: string;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  thinkingTokens?: number;
  catalogById?: Map<string, ModelCatalogEntry>;
}): number {
  const reqResolved = resolveModelAlias(params.requestedModel);
  const srvResolved = resolveModelAlias(params.servedModel);
  if (!reqResolved || !srvResolved || reqResolved === srvResolved) {
    return 0;
  }
  const reqCost = computeCostBreakdown({
    modelId: reqResolved,
    inputTokens: params.inputTokens,
    cachedTokens: params.cachedTokens,
    outputTokens: params.outputTokens,
    thinkingTokens: params.thinkingTokens,
    pricingEntry: params.catalogById?.get(reqResolved),
  }).costMicroUsd;
  const srvCost = computeCostBreakdown({
    modelId: srvResolved,
    inputTokens: params.inputTokens,
    cachedTokens: params.cachedTokens,
    outputTokens: params.outputTokens,
    thinkingTokens: params.thinkingTokens,
    pricingEntry: params.catalogById?.get(srvResolved),
  }).costMicroUsd;
  return Math.max(0, reqCost - srvCost);
}

/**
 * Returns exact integer micro-USD cost for an inference request.
 * Matches `HierarchicalBudgetCallback._compute_cost_micro_usd` in `gateway/callbacks.py`.
 */
export function computeCostMicroUsd(input: CostCalculationInput): number {
  return computeCostBreakdown(input).costMicroUsd;
}

/** Returns currently active (non-expired) temporary top-up amount in USD. */
export function computeActiveTopupUsd(
  policy: Pick<BudgetPolicy, 'tempTopupUsd' | 'tempTopupExpiresAt' | 'activeTopupGrants'>,
  now: Date = new Date(),
): number {
  if (Array.isArray(policy.activeTopupGrants) && policy.activeTopupGrants.length > 0) {
    const nowMs = now.getTime();
    let total = 0;
    for (const g of policy.activeTopupGrants) {
      if (!g || g.amountUsd <= 0) continue;
      const expMs = Date.parse(g.expiresAt);
      if (Number.isNaN(expMs) || nowMs <= expMs) {
        total += g.amountUsd;
      }
    }
    return Number(total.toFixed(4));
  }
  if (!policy.tempTopupUsd || policy.tempTopupUsd <= 0) return 0;
  if (policy.tempTopupExpiresAt) {
    const expiresMs = Date.parse(policy.tempTopupExpiresAt);
    if (!Number.isNaN(expiresMs) && now.getTime() > expiresMs) {
      return 0;
    }
  }
  return Number(policy.tempTopupUsd.toFixed(4));
}

/** Returns effective monthly limit = base monthlyUsdLimit + active non-expired tempTopupUsd. */
export function computeEffectiveLimitUsd(
  policy: Pick<
    BudgetPolicy,
    'monthlyUsdLimit' | 'monthlyUncapped' | 'tempTopupUsd' | 'tempTopupExpiresAt' | 'activeTopupGrants'
  >,
  now: Date = new Date(),
): number {
  if (policy.monthlyUncapped) return 0;
  return Number((policy.monthlyUsdLimit + computeActiveTopupUsd(policy, now)).toFixed(4));
}

/** Computes rounded percentage utilization (1 decimal place).
 *  When `monthlyUncapped` is true, returns 0 (never 100 from a $0 uncapped sentinel).
 *  When a real capped policy has `effectiveLimitUsd === 0` (hard-stop freeze),
 *  returns 100 so UI and Gateway agree that spend is frozen.
 */
export function computeUtilizationPct(
  spendUsd: number,
  effectiveLimitUsd: number,
  monthlyUncapped = false,
): number {
  if (monthlyUncapped) return 0;
  if (!Number.isFinite(effectiveLimitUsd) || effectiveLimitUsd <= 0) {
    return effectiveLimitUsd === 0 ? 100 : spendUsd > 0 ? 100 : 0;
  }
  return Number(((Math.max(0, spendUsd) / effectiveLimitUsd) * 100).toFixed(1));
}

/** Derives semantic budget status from monthly (and optional daily) utilization percentages.
 *  When `policy.monthlyUncapped === true`, monthly utilization is treated as 0 so an uncapped
 *  policy is never marked `'blocked'` from a `$0` uncapped sentinel.
 */
export function computeBudgetStatus(
  utilizationPct: number,
  policy: Pick<BudgetPolicy, 'alertPct1' | 'downgradePct' | 'hardStopPct' | 'monthlyUncapped'> = DEFAULT_BUDGET_THRESHOLDS,
  dailyUtilizationPct?: number | null,
): BudgetStatus {
  const effectiveMonthlyPct = policy.monthlyUncapped
    ? 0
    : Number.isFinite(utilizationPct)
      ? Math.max(0, utilizationPct)
      : 0;
  const effectiveDailyPct =
    dailyUtilizationPct !== null &&
    dailyUtilizationPct !== undefined &&
    Number.isFinite(dailyUtilizationPct)
      ? Math.max(0, dailyUtilizationPct)
      : null;
  const effectivePct =
    effectiveDailyPct !== null
      ? Math.max(effectiveMonthlyPct, effectiveDailyPct)
      : effectiveMonthlyPct;

  if (effectivePct >= policy.hardStopPct) return 'blocked';
  if (effectivePct >= policy.downgradePct) return 'downgraded';
  if (effectivePct >= policy.alertPct1) return 'alert';
  return 'healthy';
}

export function formatUsd(usd: number, decimals = 2): string {
  const safe = Number.isFinite(usd) ? usd : 0;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(safe);
}

// ---------------------------------------------------------------------------
// Token Monitor Metric Engines (Velocity, Activity Heatmap/Streaks, OHLC K-Line, WIF Parser)
// ---------------------------------------------------------------------------

/**
 * Additive-counter throughput rate calculation (never averages pre-divided ratios across rows).
 * Mirrors `token-monitor`'s `src/shared/usage.js` & `tokenRatePresentation.js` invariant.
 */
export function computeThroughputRates(input: {
  timedTokens: number;
  timedOutputTokens: number;
  timedDurationMs: number;
}): { outputTokPerSec: number; totalTokPerMin: number } {
  const durationMs = Number.isFinite(input.timedDurationMs) ? Math.max(0, input.timedDurationMs) : 0;
  if (durationMs <= 0) {
    return { outputTokPerSec: 0, totalTokPerMin: 0 };
  }
  const timedOut = Number.isFinite(input.timedOutputTokens) ? Math.max(0, input.timedOutputTokens) : 0;
  const timedAll = Number.isFinite(input.timedTokens) ? Math.max(0, input.timedTokens) : 0;
  const sec = durationMs / 1000;
  const min = durationMs / 60_000;
  return {
    outputTokPerSec: Number((timedOut / sec).toFixed(1)),
    totalTokPerMin: Math.round(timedAll / min),
  };
}

function assignFiveLevelIntensity(value: number, maxPositive: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(value) || value <= 0 || maxPositive <= 0) return 0;
  const ratio = value / maxPositive;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.5) return 3;
  if (ratio >= 0.25) return 2;
  return 1;
}

/**
 * Generates a contiguous UTC rolling calendar grid (`windowDays`, default 90) with 5-level
 * quantile intensity levels (`0..4`) for both tokens and USD cost, plus streak/peak engagement metrics.
 */
export function computeActivityHeatmapAndStreaks(
  dailyInputs: ReadonlyArray<{
    date: string;
    tokens: number;
    costUsd: number;
    requests: number;
    activeTimeMs?: number;
  }>,
  options: {
    todayKey: string;
    windowDays?: number;
    favoriteModelId?: string | null;
    favoriteModelName?: string | null;
    unpricedTokens?: number;
  },
): { days: ActivityHeatmapDay[]; engagement: ActivityEngagementSummary } {
  const windowDays = Math.max(7, Math.min(365, Math.floor(options.windowDays ?? 90)));
  const byDate = new Map<
    string,
    { tokens: number; costUsd: number; requests: number; activeTimeMs: number }
  >();
  for (const row of dailyInputs) {
    if (!row.date) continue;
    const prev = byDate.get(row.date) ?? { tokens: 0, costUsd: 0, requests: 0, activeTimeMs: 0 };
    prev.tokens += Math.max(0, Math.round(row.tokens || 0));
    prev.costUsd += Math.max(0, Number(row.costUsd || 0));
    prev.requests += Math.max(0, Math.round(row.requests || 0));
    prev.activeTimeMs += Math.max(0, Math.round(row.activeTimeMs || 0));
    byDate.set(row.date, prev);
  }

  const anchorMs = Date.parse(`${options.todayKey}T00:00:00.000Z`);
  const baseDate = Number.isNaN(anchorMs) ? new Date() : new Date(anchorMs);
  const dateKeys: string[] = [];
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    const d = new Date(
      Date.UTC(baseDate.getUTCFullYear(), baseDate.getUTCMonth(), baseDate.getUTCDate() - offset),
    );
    dateKeys.push(d.toISOString().slice(0, 10));
  }

  let maxTokens = 0;
  let maxCost = 0;
  for (const dk of dateKeys) {
    const item = byDate.get(dk);
    if (!item) continue;
    if (item.tokens > maxTokens) maxTokens = item.tokens;
    if (item.costUsd > maxCost) maxCost = item.costUsd;
  }

  let activeDays = 0;
  let longestStreak = 0;
  let runningStreak = 0;
  let peakDayTokens = 0;
  let peakDayCostUsd = 0;
  let peakDayDate: string | null = null;
  let totalActiveTimeMs = 0;

  const days: ActivityHeatmapDay[] = dateKeys.map((date) => {
    const item = byDate.get(date);
    const tokens = item?.tokens ?? 0;
    const costUsd = Number((item?.costUsd ?? 0).toFixed(4));
    const requests = item?.requests ?? 0;
    const activeTimeMs = item?.activeTimeMs ?? 0;
    const active = tokens > 0 || requests > 0;
    if (active) {
      activeDays += 1;
      runningStreak += 1;
      if (runningStreak > longestStreak) longestStreak = runningStreak;
    } else {
      runningStreak = 0;
    }
    if (
      active &&
      (peakDayDate === null ||
        costUsd > peakDayCostUsd ||
        (costUsd === peakDayCostUsd && tokens > peakDayTokens))
    ) {
      peakDayTokens = tokens;
      peakDayCostUsd = costUsd;
      peakDayDate = date;
    }
    totalActiveTimeMs += activeTimeMs;
    return {
      date,
      tokens,
      costUsd,
      requests,
      activeTimeMs,
      tokenIntensity: assignFiveLevelIntensity(tokens, maxTokens),
      costIntensity: assignFiveLevelIntensity(costUsd, maxCost),
    };
  });

  // Current streak: count backwards from today (allowing today to be 0 if yesterday was active)
  let currentStreak = 0;
  let idx = days.length - 1;
  if (idx >= 0 && days[idx].tokens === 0 && days[idx].requests === 0) {
    idx -= 1;
  }
  while (idx >= 0 && (days[idx].tokens > 0 || days[idx].requests > 0)) {
    currentStreak += 1;
    idx -= 1;
  }

  return {
    days,
    engagement: {
      activeDays,
      windowDays,
      currentStreak,
      longestStreak,
      peakDayTokens,
      peakDayCostUsd: Number(peakDayCostUsd.toFixed(4)),
      peakDayDate,
      activeTimeMs: totalActiveTimeMs,
      favoriteModelId: options.favoriteModelId ?? null,
      favoriteModelName: options.favoriteModelName ?? null,
      unpricedTokens: Math.max(0, Math.round(options.unpricedTokens ?? 0)),
    },
  };
}

/**
 * Aggregates ordered daily observations into multi-day OHLC K-Line candlesticks
 * for FinOps burn-rate volatility inspection.
 */
export function computeOhlcCandles(
  dailyPoints: ReadonlyArray<{ date: string; value: number }>,
  bucketDays = 3,
): OhlcCandle[] {
  if (dailyPoints.length === 0) return [];
  const step = Math.max(1, Math.floor(bucketDays));
  const candles: OhlcCandle[] = [];
  for (let i = 0; i < dailyPoints.length; i += step) {
    const slice = dailyPoints.slice(i, i + step);
    if (slice.length === 0) continue;
    const vals = slice.map((p) => (Number.isFinite(p.value) ? Math.max(0, p.value) : 0));
    const open = vals[0];
    const close = vals[vals.length - 1];
    const high = Math.max(...vals);
    const low = Math.min(...vals);
    const total = vals.reduce((acc, v) => acc + v, 0);
    const startDate = slice[0].date;
    const endDate = slice[slice.length - 1].date;
    candles.push({
      bucketLabel: startDate === endDate ? startDate.slice(5) : `${startDate.slice(5)}–${endDate.slice(5)}`,
      startDate,
      endDate,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      total: Number(total.toFixed(4)),
      up: close >= open,
    });
  }
  return candles;
}

/**
 * Parses a GCP Cloud Identity email or BYOID / Workforce Identity Federation (WIF) principal string
 * (e.g. `principal://iam.googleapis.com/locations/global/workforcePools/<pool>/subject/<email_or_sub>`)
 * into a canonical auth method, lookup key, and normalized email when present.
 */
export function parseWifOrCloudIdentityPrincipal(rawPrincipal: string | null | undefined): {
  authMethod: DirectAuthMethod;
  email: string | null;
  subject: string | null;
  poolId: string | null;
  isGatewayServiceAccount: boolean;
} {
  const raw = (rawPrincipal ?? '').trim();
  if (!raw) {
    return {
      authMethod: 'cloud_identity',
      email: null,
      subject: null,
      poolId: null,
      isGatewayServiceAccount: false,
    };
  }
  const lower = raw.toLowerCase();
  const isGatewaySa =
    lower.includes('agy-gateway-sa') ||
    (lower.endsWith('.gserviceaccount.com') && lower.includes('gateway'));

  const wifMatch = raw.match(
    /^principal:\/\/iam\.googleapis\.com\/locations\/[^/]+\/workforcePools\/([^/]+)\/subject\/(.+)$/i,
  );
  if (wifMatch) {
    const poolId = wifMatch[1] || null;
    const subject = decodeURIComponent(wifMatch[2] || '').trim();
    const email = subject.includes('@') ? subject.toLowerCase() : null;
    return {
      authMethod: 'wif',
      email,
      subject: subject || null,
      poolId,
      isGatewayServiceAccount: isGatewaySa,
    };
  }

  const cleanedEmail = lower.replace(/^accounts\.google\.com:/, '');
  const looksLikeEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanedEmail);
  return {
    authMethod: 'cloud_identity',
    email: looksLikeEmail ? cleanedEmail : null,
    subject: raw,
    poolId: null,
    isGatewayServiceAccount: isGatewaySa,
  };
}
