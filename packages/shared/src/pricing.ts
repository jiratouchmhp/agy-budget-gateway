/**
 * Canonical Vertex AI Model Garden pricing catalog, micro-USD budget math,
 * alias resolution, and status calculation helpers.
 *
 * Kept strictly aligned with `gateway/callbacks.py` and `gateway/config.yaml`
 * so Python LiteLLM hooks and the TypeScript Control Plane compute identical
 * integer micro-USD charges ($1.00 = 1,000,000 micro-USD).
 */

import type {
  BudgetPolicy,
  BudgetStatus,
  CostBreakdown,
  CostCalculationInput,
  ModelCatalogEntry,
  OpsSettings,
} from './types.js';

export const MICRO_USD = 1_000_000;

export const DEFAULT_BUDGET_THRESHOLDS = {
  alertPct1: 70,
  alertPct2: 85,
  downgradePct: 90,
  hardStopPct: 100,
} as const;

/** Default 90% auto-downgrade map (matches `db/schema.sql` & `gateway/callbacks.py`). */
export const DEFAULT_DOWNGRADE_MAP: Record<string, string> = {
  'claude-opus-5-5': 'gemini-3.8-flash',
  'claude-sonnet-5-5': 'gemini-3.8-flash',
  'gemini-4-argon': 'gemini-3.8-flash',
  'gemini-3.1-pro-preview': 'gemini-3.8-flash',
  'gemini-2.5-pro': 'gemini-2.5-flash',
  'gpt-6-2-astra': 'gemini-3.8-flash',
};

/** Antigravity thinking-tier & shorthand aliases (matches `gateway/config.yaml`). */
export const MODEL_ALIAS_MAP: Record<string, string> = {
  'gemini-2.5-flash-low': 'gemini-2.5-flash',
  'gemini-2.5-flash-medium': 'gemini-2.5-flash',
  'gemini-2.5-flash-high': 'gemini-2.5-flash',
  'gemini-2.5-pro-low': 'gemini-2.5-pro',
  'gemini-2.5-pro-medium': 'gemini-2.5-pro',
  'gemini-2.5-pro-high': 'gemini-2.5-pro',
  'gemini-3.1-flash-lite-preview': 'gemini-3.1-flash-lite',
  'gemini-3.8-flash-low': 'gemini-3.8-flash',
  'gemini-3.8-flash-medium': 'gemini-3.8-flash',
  'gemini-3.8-flash-high': 'gemini-3.8-flash',
  'gemini-4-argon-low': 'gemini-4-argon',
  'gemini-4-argon-medium': 'gemini-4-argon',
  'gemini-4-argon-high': 'gemini-4-argon',
  'opus-5-5': 'claude-opus-5-5',
  'claude-opus-5-5-thinking': 'claude-opus-5-5',
  'sonnet-5-5': 'claude-sonnet-5-5',
};

/**
 * Canonical baseline Model Garden catalog & pricing table (USD per 1M tokens).
 * Ops teams can edit rates, add models, or toggle availability live via Control Plane CRUD.
 */
export const DEFAULT_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    modelId: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash-Lite',
    provider: 'google',
    tier: 'flash_lite',
    enabled: true,
    inputUsdPer1m: 0.10,
    outputUsdPer1m: 0.40,
    cachedInputUsdPer1m: 0.01,
    thinkingOutputUsdPer1m: 0.40,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 0.30,
    outputUsdPer1m: 2.50,
    cachedInputUsdPer1m: 0.03,
    thinkingOutputUsdPer1m: 2.50,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    provider: 'google',
    tier: 'flash',
    enabled: true,
    inputUsdPer1m: 0.30,
    outputUsdPer1m: 2.50,
    cachedInputUsdPer1m: 0.03,
    thinkingOutputUsdPer1m: 2.50,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
  },
  {
    modelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'google',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 1.25,
    outputUsdPer1m: 10.00,
    cachedInputUsdPer1m: 0.125,
    thinkingOutputUsdPer1m: 10.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-2.5-flash',
  },
  {
    modelId: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro (Preview)',
    provider: 'google',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 2.00,
    outputUsdPer1m: 12.00,
    cachedInputUsdPer1m: 0.20,
    thinkingOutputUsdPer1m: 12.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-3.8-flash',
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
    thinkingOutputUsdPer1m: 20.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 2.0,
    downgradeTargetModelId: 'gemini-3.8-flash',
  },
  {
    modelId: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    tier: 'pro',
    enabled: true,
    inputUsdPer1m: 3.00,
    outputUsdPer1m: 15.00,
    cachedInputUsdPer1m: 0.30,
    thinkingOutputUsdPer1m: 15.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-3.8-flash',
  },
  {
    modelId: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    provider: 'anthropic',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 15.00,
    outputUsdPer1m: 75.00,
    cachedInputUsdPer1m: 1.50,
    thinkingOutputUsdPer1m: 75.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-3.8-flash',
  },
  {
    modelId: 'gpt-6-2-astra',
    displayName: 'GPT-6.2 Astra',
    provider: 'openai',
    tier: 'frontier',
    enabled: true,
    inputUsdPer1m: 10.00,
    outputUsdPer1m: 30.00,
    cachedInputUsdPer1m: 1.00,
    thinkingOutputUsdPer1m: 30.00,
    longContextThreshold: 200_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: 'gemini-3.8-flash',
  },
] as const;

export const DEFAULT_MODEL_PRICING_MAP: Record<string, ModelCatalogEntry> = Object.fromEntries(
  DEFAULT_MODEL_CATALOG.map((entry) => [entry.modelId, entry]),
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
  alertEmailRecipients: ['finops-alerts@acme-enterprise.internal', 'soc-ai@acme-enterprise.internal'],
  defaultResetTimezone: 'UTC',
  gatewayPublicHost: 'https://agy-gateway.corp.internal',
  controlPlaneHost: 'https://ai-portal.corp.internal',
  promptAuditRetentionDays: 90,
  autoDowngradeEnabled: true,
  bqBillingExportTable: null,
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
  const normalized = modelId.trim().replace(/^(?:vertex_ai\/|models\/)/, '');
  return MODEL_ALIAS_MAP[normalized] ?? normalized;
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

export function resolveDowngradeModel(
  modelId: string,
  customDowngradeMap?: Record<string, string>,
  catalog?: readonly ModelCatalogEntry[],
): string | null {
  const resolved = resolveModelAlias(modelId);
  if (customDowngradeMap && customDowngradeMap[resolved]) {
    const target = customDowngradeMap[resolved];
    return target !== resolved ? target : null;
  }
  if (catalog) {
    const found = catalog.find((m) => m.modelId === resolved);
    if (found) {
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
  const pricing = input.pricingEntry ?? DEFAULT_MODEL_PRICING_MAP[resolvedModelId] ?? FALLBACK_PRICING;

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

  const costMicroUsd = Math.round(
    billableInputTokens * pricing.inputUsdPer1m * multiplier +
      cachedTokens * pricing.cachedInputUsdPer1m +
      outputTokens * pricing.outputUsdPer1m * multiplier +
      thinkingTokens * thinkingRate * multiplier,
  );

  const cacheSavingsMicroUsd = Math.round(
    cachedTokens * Math.max(pricing.inputUsdPer1m * multiplier - pricing.cachedInputUsdPer1m, 0),
  );

  return {
    modelId: input.modelId,
    resolvedModelId,
    costMicroUsd,
    costUsd: microUsdToUsd(costMicroUsd),
    cacheSavingsMicroUsd,
    cacheSavingsUsd: microUsdToUsd(cacheSavingsMicroUsd),
    longContextApplied,
    multiplier,
  };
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
  policy: Pick<BudgetPolicy, 'tempTopupUsd' | 'tempTopupExpiresAt'>,
  now: Date = new Date(),
): number {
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
  policy: Pick<BudgetPolicy, 'monthlyUsdLimit' | 'tempTopupUsd' | 'tempTopupExpiresAt'>,
  now: Date = new Date(),
): number {
  return Number((policy.monthlyUsdLimit + computeActiveTopupUsd(policy, now)).toFixed(4));
}

/** Computes rounded percentage utilization (1 decimal place). */
export function computeUtilizationPct(spendUsd: number, limitUsd: number): number {
  if (!Number.isFinite(limitUsd) || limitUsd <= 0) {
    return spendUsd > 0 ? 100 : 0;
  }
  return Number(((Math.max(0, spendUsd) / limitUsd) * 100).toFixed(1));
}

/** Derives semantic budget status from monthly (and optional daily) utilization percentages. */
export function computeBudgetStatus(
  utilizationPct: number,
  policy: Pick<BudgetPolicy, 'alertPct1' | 'downgradePct' | 'hardStopPct'> = DEFAULT_BUDGET_THRESHOLDS,
  dailyUtilizationPct?: number | null,
): BudgetStatus {
  const effectivePct =
    dailyUtilizationPct !== null && dailyUtilizationPct !== undefined
      ? Math.max(utilizationPct, dailyUtilizationPct)
      : utilizationPct;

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
