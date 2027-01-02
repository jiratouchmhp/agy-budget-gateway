import type { FastifyInstance } from 'fastify';
import {
  BRAND_NAME,
  ChargebackQuerySchema,
  EFFORT_TIER_LABELS,
  FOCUS_12_HEADERS,
  FORECAST_HISTORY_DAYS,
  FinOpsEfficiencyQuerySchema,
  SendFinOpsDigestInputSchema,
  addDaysToDateKey,
  compareWithSeats,
  computeCostBreakdown,
  computeMissedCacheOpportunityUsd,
  computeSpendConcentration,
  computeSpendDrivers,
  computeUsageCost,
  computeUtilizationPct,
  escapeFinOpsCsvCell,
  extractEffortTier,
  forecastMonthEnd,
  generateFinOpsRecommendations,
  getBillingMonthBounds,
  getDefaultModelPricing,
  getMonthFraction,
  isEvalClientSurface,
  isSafeHttpsIssuerUrl,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type AllocationHealth,
  type BillingPeriodClosureSnapshot,
  type ChargebackReportResponse,
  type CommitmentPool,
  type CostCenterBvaRow,
  type DisplayCurrency,
  type EffortTier,
  type EffortTierRow,
  type FinOpsDigestPayload,
  type FinOpsEfficiencyResponse,
  type Focus12Record,
  type ModelCatalogEntry,
  type ModelEfficiencyRow,
  type ModelPricingHistoryEntry,
  type ModelProvider,
  type PeriodChargebackCostCenterRow,
  type RunawayBurstEvent,
  type RunawayTriggerReason,
  type ScopeType,
  type SendDigestResponse,
  type TelemetrySourceHealth,
  type UnitEconomicsDailyPoint,
  type UsageTimeRange,
  type WhatIfBaseline,
  type WhatIfModelBaseline,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import { decryptWebhookUrl } from '../services/alertDispatcher.js';
import {
  getLocalMidnightIsoInTz,
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
  ANALYTICS_RESPONSE_CACHE_TTL_MS,
  DEFAULT_DATA_UNAVAILABLE_REASON,
  buildAnalyticsViewerKey,
  createScopedResponseCache,
  fetchUnifiedTelemetry,
  getFinopsCacheEpoch,
  longContextUse,
  resolveSingleBillingMonthForWindow,
  resolveUsageWindow,
  selectClosedSnapshotRowsForScope,
} from '../services/telemetryAggregator.js';
import { assertSafeModelApiBaseWithDns } from '../services/modelOnboardingService.js';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';

export function isEphemeralProbeModel(model?: string | null): boolean {
  return Boolean(model && model.trim().toLowerCase().startsWith('__agy_probe_'));
}

function isEphemeralProbeBucket(
  bucket: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  return (
    isEphemeralProbeModel(bucket.servedModel) ||
    isEphemeralProbeModel(bucket.requestedModel) ||
    isEvalClientSurface(bucket.clientSurface)
  );
}

function inferProvider(modelId: string, catalogById: Map<string, ModelCatalogEntry>): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const fromCatalog = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (fromCatalog) return fromCatalog.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('llama') || lower.includes('meta/')) return 'meta';
  if (lower.includes('mistral') || lower.includes('codestral') || lower.includes('mixtral')) {
    return 'mistral';
  }
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen')) return 'qwen';
  if (lower.includes('bedrock')) return 'aws_bedrock';
  if (lower.includes('groq')) return 'groq';
  if (lower.includes('together')) return 'together';
  if (lower.includes('openrouter')) return 'openrouter';
  if (lower.includes('jamba') || lower.includes('ai21')) return 'ai21';
  if (lower.includes('glm-') || lower.includes('zai-org')) return 'zai';
  if (lower.includes('palmyra') || lower.includes('writer/')) return 'writer';
  if (lower.includes('kimi-') || lower.includes('moonshot')) return 'moonshot';
  if (lower.includes('minimax')) return 'minimax';
  if (lower.includes('gemini') || lower.includes('palm') || lower.includes('imagen')) {
    return 'google';
  }
  return 'google';
}

function publisherNameForProvider(provider: ModelProvider): string {
  switch (provider) {
    case 'google':
      return 'Google';
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    case 'xai':
      return 'xAI';
    case 'meta':
      return 'Meta';
    case 'mistral':
      return 'Mistral AI';
    case 'deepseek':
      return 'DeepSeek';
    case 'qwen':
      return 'Alibaba Qwen';
    case 'aws_bedrock':
      return 'Amazon Bedrock';
    case 'groq':
      return 'Groq';
    case 'together':
      return 'Together AI';
    case 'openrouter':
      return 'OpenRouter';
    case 'azure_openai':
      return 'Microsoft Azure OpenAI';
    case 'custom_openai':
      return 'Custom OpenAI-Compatible';
    case 'ai21':
      return 'AI21 Labs';
    case 'zai':
      return 'Z.ai (Zhipu)';
    case 'writer':
      return 'Writer';
    case 'moonshot':
      return 'Moonshot AI';
    case 'minimax':
      return 'MiniMax';
    case 'vertex_partner':
      return 'Vertex AI Partner';
  }
}

function resolveFocusProviderAndService(
  entry: ModelCatalogEntry | undefined,
  provider: ModelProvider,
): { providerName: string; serviceName: string } {
  const backend = entry?.deploymentBackend;
  if (backend === 'vertex_dedicated_endpoint') {
    return {
      providerName: 'Google Cloud',
      serviceName: 'Vertex AI Dedicated Endpoint',
    };
  }
  const isExternal =
    backend === 'external_provider_key' ||
    backend === 'openai_compatible_custom' ||
    entry?.billingReconciliation === 'gateway_estimated_only' ||
    provider === 'azure_openai' ||
    provider === 'custom_openai' ||
    provider === 'aws_bedrock' ||
    provider === 'groq' ||
    provider === 'together' ||
    provider === 'openrouter';

  if (!isExternal) {
    return {
      providerName: 'Google Cloud',
      serviceName: 'Vertex AI / Antigravity PAYG',
    };
  }

  switch (provider) {
    case 'openai':
      return {
        providerName: 'OpenAI',
        serviceName:
          backend === 'openai_compatible_custom' ? 'Custom OpenAI-Compatible Endpoint' : 'OpenAI API',
      };
    case 'anthropic':
      return { providerName: 'Anthropic', serviceName: 'Anthropic API' };
    case 'azure_openai':
      return { providerName: 'Azure OpenAI', serviceName: 'Azure OpenAI Service' };
    case 'aws_bedrock':
      return { providerName: 'AWS', serviceName: 'Amazon Bedrock' };
    case 'groq':
      return { providerName: 'Groq', serviceName: 'Groq API' };
    case 'together':
      return { providerName: 'Together AI', serviceName: 'Together AI API' };
    case 'openrouter':
      return { providerName: 'OpenRouter', serviceName: 'OpenRouter API' };
    case 'qwen':
      return { providerName: 'Alibaba Cloud', serviceName: 'Qwen API' };
    case 'xai':
      return { providerName: 'xAI', serviceName: 'xAI API' };
    case 'mistral':
      return { providerName: 'Mistral AI', serviceName: 'Mistral AI API' };
    case 'deepseek':
      return { providerName: 'DeepSeek', serviceName: 'DeepSeek API' };
    case 'meta':
      return {
        providerName: 'Meta',
        serviceName:
          backend === 'openai_compatible_custom' ? 'Custom OpenAI-Compatible Endpoint' : 'Meta Llama API',
      };
    case 'custom_openai':
      return {
        providerName: 'Custom OpenAI-Compatible',
        serviceName: 'Custom OpenAI-Compatible Endpoint',
      };
    case 'google':
      return {
        providerName: 'Google',
        serviceName:
          backend === 'openai_compatible_custom' ? 'Custom OpenAI-Compatible Endpoint' : 'Google AI API',
      };
    case 'ai21':
      return { providerName: 'AI21 Labs', serviceName: 'AI21 Labs API' };
    case 'zai':
      return { providerName: 'Z.ai (Zhipu)', serviceName: 'Z.ai API' };
    case 'writer':
      return { providerName: 'Writer', serviceName: 'Writer API' };
    case 'moonshot':
      return { providerName: 'Moonshot AI', serviceName: 'Moonshot AI API' };
    case 'minimax':
      return { providerName: 'MiniMax', serviceName: 'MiniMax API' };
    case 'vertex_partner':
      return { providerName: 'Vertex AI Partner', serviceName: 'Vertex AI Partner Model API' };
  }
}

const DIGEST_CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

const ZERO_DECIMAL_CURRENCIES = new Set<DisplayCurrency>(['JPY', 'IDR']);

function formatDigestMoney(
  usd: number,
  currency: DisplayCurrency | undefined,
  exchangeRateToUsd: number | undefined,
  decimals = 2,
): string {
  const safeCur: DisplayCurrency =
    currency && currency in DIGEST_CURRENCY_SYMBOLS ? currency : 'USD';
  const safeRate =
    safeCur !== 'USD' &&
    typeof exchangeRateToUsd === 'number' &&
    Number.isFinite(exchangeRateToUsd) &&
    exchangeRateToUsd > 0
      ? exchangeRateToUsd
      : 1;
  const converted = (Number.isFinite(usd) ? usd : 0) * safeRate;
  const sym = DIGEST_CURRENCY_SYMBOLS[safeCur];
  const resolvedDecimals = ZERO_DECIMAL_CURRENCIES.has(safeCur) ? 0 : decimals;
  const formatted = Math.abs(converted).toLocaleString('en-US', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  });
  return converted < 0 ? `-${sym}${formatted}` : `${sym}${formatted}`;
}

/** The selected period, with its first day and the day after its last one as billing timestamps. */
function formatFocusUtcInstant(dateKey: string, timeZone: string): string {
  return getLocalMidnightIsoInTz(dateKey, timeZone).replace(/\.000Z$/, 'Z');
}

function resolveBillingWindow(
  query: { range: UsageTimeRange; month?: string; from?: string; to?: string },
  now: Date,
  timeZone: string,
  billingCycleStartDay: number,
) {
  const period = resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
  return {
    ...period,
    billingPeriodStart: `${period.rangeStartDate}T00:00:00Z`,
    billingPeriodEnd: `${addDaysToDateKey(period.rangeEndDate, 1)}T00:00:00Z`,
  };
}

export type Focus12PricingCategory = 'Committed' | 'Negotiated' | 'Standard';

export type EnterpriseFocus12Record = Omit<Focus12Record, 'PricingCategory'> & {
  PricingCategory: Focus12PricingCategory;
  ContractedCost: number;
};

const ENTERPRISE_FOCUS_12_HEADERS: readonly (keyof EnterpriseFocus12Record)[] = [
  ...FOCUS_12_HEADERS,
  ...(FOCUS_12_HEADERS.includes('ContractedCost' as keyof Focus12Record)
    ? []
    : (['ContractedCost'] as const)),
];

function escapeEnterpriseFocusCsvCell(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string' && /^[\s\u0000-\u001f]+[=+\-@\t\r]/.test(raw)) {
    return escapeFinOpsCsvCell(`'${raw}`);
  }
  return escapeFinOpsCsvCell(raw);
}

function buildEnterpriseFocus12Csv(rows: readonly EnterpriseFocus12Record[]): string {
  const lines: string[] = [ENTERPRISE_FOCUS_12_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(
      ENTERPRISE_FOCUS_12_HEADERS.map((col) => escapeEnterpriseFocusCsvCell(row[col])).join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function normalizeCommitmentProvider(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (
    s === 'google' ||
    s === 'gcp' ||
    s === 'google cloud' ||
    s === 'google_cloud' ||
    s === 'vertex' ||
    s === 'vertex_ai' ||
    s === 'vertex ai'
  ) {
    return 'google';
  }
  if (s === 'azure' || s === 'azure_openai' || s === 'azure openai') {
    return 'azure_openai';
  }
  return s;
}

function normalizeFocusPricingCategory(raw?: string | null): Focus12PricingCategory {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'committed' || lower === 'commit' || lower === 'cud' || lower === 'gsu') {
    return 'Committed';
  }
  if (lower === 'negotiated' || lower === 'contracted' || lower === 'enterprise') {
    return 'Negotiated';
  }
  return 'Standard';
}

function resolveEffectiveRateCardAndCommitment(params: {
  usageDate: string;
  resolvedModel: string;
  displayName: string;
  provider: ModelProvider;
  pricingHistoryByModel: Map<string, ModelPricingHistoryEntry[]>;
  activeCommitments: readonly CommitmentPool[];
}): {
  pricingCategory: Focus12PricingCategory;
  discountPct: number;
  matchedRateCard: ModelPricingHistoryEntry | null;
  matchedCommitment: CommitmentPool | null;
} {
  const {
    usageDate,
    resolvedModel,
    displayName,
    provider,
    pricingHistoryByModel,
    activeCommitments,
  } = params;

  const modelHistory = pricingHistoryByModel.get(resolvedModel) ?? [];
  let matchedRateCard: ModelPricingHistoryEntry | null = null;
  for (const entry of modelHistory) {
    const effDate = String(entry.effectiveFrom ?? '').slice(0, 10);
    if (!effDate || effDate <= usageDate) {
      matchedRateCard = entry;
      break;
    }
  }

  const normModelProvider = normalizeCommitmentProvider(provider);
  const modelLower = resolvedModel.toLowerCase();
  const displayLower = displayName.toLowerCase();

  let matchedCommitment: CommitmentPool | null = null;
  for (const pool of activeCommitments) {
    if (pool.status !== 'active') continue;
    const fromDate = String(pool.effectiveFrom ?? '').slice(0, 10);
    if (fromDate && fromDate > usageDate) continue;
    const toDate = pool.effectiveTo ? String(pool.effectiveTo).slice(0, 10) : '';
    if (toDate && usageDate > toDate) continue;

    const normPoolProvider = normalizeCommitmentProvider(pool.provider);
    if (normPoolProvider !== 'all' && normPoolProvider !== normModelProvider) {
      continue;
    }

    if (pool.modelFamily && pool.modelFamily.trim().length > 0) {
      const fam = pool.modelFamily.trim().toLowerCase();
      if (!modelLower.includes(fam) && !displayLower.includes(fam)) {
        continue;
      }
    }

    if (
      !matchedCommitment ||
      (pool.discountPct ?? 0) > (matchedCommitment.discountPct ?? 0)
    ) {
      matchedCommitment = pool;
    }
  }

  const rateCardDiscountPct = matchedRateCard
    ? Math.max(0, Math.min(100, matchedRateCard.contractedDiscountPct ?? 0))
    : 0;
  const cudDiscountPct = matchedCommitment
    ? Math.max(0, Math.min(100, matchedCommitment.discountPct ?? 0))
    : 0;

  if (matchedCommitment && (cudDiscountPct > 0 || matchedCommitment.monthlyCommitmentUsd > 0)) {
    return {
      pricingCategory: 'Committed',
      discountPct: Math.max(cudDiscountPct, rateCardDiscountPct),
      matchedRateCard,
      matchedCommitment,
    };
  }

  if (matchedRateCard) {
    const cardCat = normalizeFocusPricingCategory(matchedRateCard.pricingCategory);
    if (rateCardDiscountPct > 0 || cardCat !== 'Standard') {
      return {
        pricingCategory: cardCat === 'Committed' ? 'Committed' : 'Negotiated',
        discountPct: rateCardDiscountPct,
        matchedRateCard,
        matchedCommitment: null,
      };
    }
  }

  return {
    pricingCategory: 'Standard',
    discountPct: 0,
    matchedRateCard,
    matchedCommitment: null,
  };
}

export function buildFocus12RecordsFromBuckets(params: {
  buckets: readonly UsageAnalyticsBucketRow[];
  rangeStartDate: string;
  rangeEndDate: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  orgId: string;
  orgName: string;
  buById: Map<string, { name: string; costCenter: string | null }>;
  teamById: Map<string, { name: string }>;
  catalogById: Map<string, ModelCatalogEntry>;
  pricingHistory?: readonly ModelPricingHistoryEntry[];
  commitmentPools?: readonly CommitmentPool[];
  timeZone?: string;
}): EnterpriseFocus12Record[] {
  const {
    buckets,
    rangeStartDate,
    rangeEndDate,
    billingPeriodStart,
    billingPeriodEnd,
    orgId,
    orgName,
    buById,
    teamById,
    catalogById,
    pricingHistory = [],
    commitmentPools = [],
    timeZone = 'UTC',
  } = params;

  // Group pricing history by canonical modelId sorted newest effective_from first
  const pricingHistoryByModel = new Map<string, ModelPricingHistoryEntry[]>();
  for (const entry of pricingHistory) {
    const canonical = resolveModelAlias(entry.modelId);
    const list = pricingHistoryByModel.get(canonical) ?? [];
    list.push(entry);
    pricingHistoryByModel.set(canonical, list);
  }
  for (const list of pricingHistoryByModel.values()) {
    list.sort(
      (a, b) =>
        b.effectiveFrom.localeCompare(a.effectiveFrom) ||
        b.createdAt.localeCompare(a.createdAt),
    );
  }
  const activeCommitments = commitmentPools.filter((c) => c.status === 'active');

  const records: EnterpriseFocus12Record[] = [];
  for (const b of buckets) {
    if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;
    if (isEphemeralProbeBucket(b)) continue;
    const calc = computeUsageCost(b, catalogById);
    const catalogEntry = catalogById.get(calc.resolvedModel);
    const knownPricing = catalogEntry ?? getDefaultModelPricing(calc.resolvedModel);
    const fallbackPer1m = knownPricing
      ? null
      : computeCostBreakdown({
          modelId: calc.resolvedModel,
          inputTokens: 1_000_000,
          cachedTokens: 0,
          outputTokens: 1_000_000,
          thinkingTokens: 1_000_000,
        });
    const fallbackCachedPer1m = knownPricing
      ? null
      : computeCostBreakdown({
          modelId: calc.resolvedModel,
          inputTokens: 1_000_000,
          cachedTokens: 1_000_000,
          outputTokens: 0,
          thinkingTokens: 0,
        });
    const pricing = knownPricing ?? {
      inputUsdPer1m: fallbackPer1m!.inputCostUsd,
      cachedInputUsdPer1m: fallbackCachedPer1m!.cachedInputCostUsd,
      outputUsdPer1m: fallbackPer1m!.outputCostUsd,
      thinkingOutputUsdPer1m: fallbackPer1m!.thinkingCostUsd,
    };
    const provider = inferProvider(calc.resolvedModel, catalogById);
    const focusProvider = resolveFocusProviderAndService(catalogEntry, provider);
    const contractResolution = resolveEffectiveRateCardAndCommitment({
      usageDate: b.usageDate,
      resolvedModel: calc.resolvedModel,
      displayName: catalogEntry?.displayName ?? calc.resolvedModel,
      provider,
      pricingHistoryByModel,
      activeCommitments,
    });
    const discountMultiplier = Math.max(0, 1 - contractResolution.discountPct / 100);
    const rateCard = contractResolution.matchedRateCard;
    const buMeta = buById.get(b.buId);
    const teamMeta = teamById.get(b.teamId);
    const chargeStart = formatFocusUtcInstant(b.usageDate, timeZone);
    const chargeEnd = formatFocusUtcInstant(addDaysToDateKey(b.usageDate, 1), timeZone);

    const tags = JSON.stringify({
      cost_center: buMeta?.costCenter ?? 'UNASSIGNED',
      team_id: b.teamId,
      team_name: teamMeta?.name ?? b.teamId,
      user_email: b.userEmail,
      client_surface: b.clientSurface || 'antigravity',
      auth_method: b.authMethod ?? 'gateway_key',
      budget_action: b.budgetAction,
      ...(contractResolution.discountPct > 0
        ? { contracted_discount_pct: contractResolution.discountPct }
        : {}),
      ...(contractResolution.matchedCommitment
        ? { commitment_pool: contractResolution.matchedCommitment.name }
        : {}),
    });

    const listThinkingRate =
      pricing.thinkingOutputUsdPer1m > 0
        ? pricing.thinkingOutputUsdPer1m
        : pricing.outputUsdPer1m;

    const components: Array<{
      skuPriceId: string;
      tokens: number;
      listUnitPrice: number;
      listCost: number;
      baseEffectiveCost: number;
      rateCardUnitPrice: number | null;
    }> = [
      {
        skuPriceId: `${calc.resolvedModel}:input_uncached`,
        tokens: calc.uncachedInputTokens,
        listUnitPrice: pricing.inputUsdPer1m,
        listCost: (calc.uncachedInputTokens * pricing.inputUsdPer1m) / 1_000_000,
        baseEffectiveCost: calc.inputCostUsd,
        rateCardUnitPrice: rateCard ? rateCard.inputUsdPer1m : null,
      },
      {
        skuPriceId: `${calc.resolvedModel}:input_cached`,
        tokens: calc.cachedInputTokens,
        listUnitPrice: pricing.inputUsdPer1m, // List price before prompt cache discount
        listCost: (calc.cachedInputTokens * pricing.inputUsdPer1m) / 1_000_000,
        baseEffectiveCost: calc.cachedInputCostUsd,
        rateCardUnitPrice: rateCard ? rateCard.cachedInputUsdPer1m : null,
      },
      {
        skuPriceId: `${calc.resolvedModel}:output_visible`,
        tokens: calc.outputTokens,
        listUnitPrice: pricing.outputUsdPer1m,
        listCost: (calc.outputTokens * pricing.outputUsdPer1m) / 1_000_000,
        baseEffectiveCost: calc.outputCostUsd,
        rateCardUnitPrice: rateCard ? rateCard.outputUsdPer1m : null,
      },
      {
        skuPriceId: `${calc.resolvedModel}:output_thinking`,
        tokens: calc.thinkingTokens,
        listUnitPrice: listThinkingRate,
        listCost: (calc.thinkingTokens * listThinkingRate) / 1_000_000,
        baseEffectiveCost: calc.thinkingCostUsd,
        rateCardUnitPrice: rateCard
          ? rateCard.thinkingOutputUsdPer1m > 0
            ? rateCard.thinkingOutputUsdPer1m
            : rateCard.outputUsdPer1m
          : null,
      },
    ];

    const cudDiscountMultiplier =
      contractResolution.matchedCommitment &&
      (contractResolution.matchedCommitment.discountPct ?? 0) > 0
        ? Math.max(0, 1 - Math.min(100, contractResolution.matchedCommitment.discountPct ?? 0) / 100)
        : 1;
    const rateCardIsStandardUncontracted =
      Boolean(rateCard) &&
      normalizeFocusPricingCategory(rateCard?.pricingCategory) === 'Standard' &&
      (rateCard?.contractedDiscountPct ?? 0) <= 0;

    for (const comp of components) {
      if (comp.tokens <= 0 && comp.baseEffectiveCost <= 0) continue;
      let pricingCategory: Focus12PricingCategory = contractResolution.pricingCategory;
      let contractedRaw = comp.baseEffectiveCost * discountMultiplier;
      let effectiveListUnitPrice = comp.listUnitPrice;
      let effectiveListCost = comp.listCost;

      // Honor effective-dated rate cards directly (including historical rate cards priced
      // higher than today's catalog) and NEVER double-discount already-contracted unit prices.
      if (
        rateCard &&
        comp.rateCardUnitPrice !== null &&
        comp.rateCardUnitPrice >= 0 &&
        comp.tokens > 0
      ) {
        const rateCardBaseRaw = (comp.tokens * comp.rateCardUnitPrice) / 1_000_000;
        // Only apply a separate CUD commitment discount on top of a Standard uncontracted
        // historical rate card; Negotiated/Committed rate card unit prices are already net.
        contractedRaw = rateCardIsStandardUncontracted
          ? rateCardBaseRaw * cudDiscountMultiplier
          : rateCardBaseRaw;
        if (rateCardBaseRaw > effectiveListCost) {
          effectiveListCost = rateCardBaseRaw;
          effectiveListUnitPrice = comp.rateCardUnitPrice;
        }
        if (pricingCategory === 'Standard' && contractedRaw < effectiveListCost - 1e-9) {
          pricingCategory = 'Negotiated';
        }
      }

      const contracted = Number(Math.max(0, contractedRaw).toFixed(6));
      const eff = contracted;
      const list = Number(Math.max(eff, effectiveListCost).toFixed(6));
      records.push({
        BillingPeriodStart: billingPeriodStart,
        BillingPeriodEnd: billingPeriodEnd,
        ChargePeriodStart: chargeStart,
        ChargePeriodEnd: chargeEnd,
        ChargeCategory: 'Usage',
        ChargeFrequency: 'Usage-Based',
        BillingAccountId: orgId,
        BillingAccountName: orgName,
        SubAccountId: b.buId,
        SubAccountName: buMeta?.name ?? b.buId,
        ProviderName: focusProvider.providerName,
        PublisherName: publisherNameForProvider(provider),
        ServiceCategory: 'AI and Machine Learning',
        ServiceName: focusProvider.serviceName as Focus12Record['ServiceName'],
        SkuId: calc.resolvedModel,
        SkuPriceId: comp.skuPriceId,
        PricingCategory: pricingCategory,
        PricingUnit: '1M Tokens',
        PricingQuantity: Number((comp.tokens / 1_000_000).toFixed(6)),
        ListUnitPrice: Number(effectiveListUnitPrice.toFixed(6)),
        ListCost: list,
        ContractedCost: contracted,
        EffectiveCost: eff,
        BilledCost: eff,
        BillingCurrency: 'USD',
        Tags: tags,
      });
    }
  }

  return records.sort(
    (a, b) =>
      b.ChargePeriodStart.localeCompare(a.ChargePeriodStart) ||
      b.EffectiveCost - a.EffectiveCost,
  );
}

/** Builds summary FOCUS 1.2 records from a saved closed-period chargeback snapshot. */
export function buildFocus12RecordsFromSnapshot(params: {
  rows: readonly PeriodChargebackCostCenterRow[];
  unattributedSpendUsd: number;
  billingMonth: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  orgId: string;
  orgName: string;
  lockedCurrency: DisplayCurrency;
  lockedFxRate: number;
}): EnterpriseFocus12Record[] {
  const {
    rows,
    unattributedSpendUsd,
    billingMonth,
    billingPeriodStart,
    billingPeriodEnd,
    orgId,
    orgName,
    lockedCurrency,
    lockedFxRate,
  } = params;
  const records: EnterpriseFocus12Record[] = [];
  for (const row of rows) {
    const cost = Number(Math.max(0, row.actualSpendUsd).toFixed(6));
    records.push({
      BillingPeriodStart: billingPeriodStart,
      BillingPeriodEnd: billingPeriodEnd,
      ChargePeriodStart: billingPeriodStart,
      ChargePeriodEnd: billingPeriodEnd,
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: orgId,
      BillingAccountName: orgName,
      SubAccountId: row.buIds.length === 1 ? row.buIds[0] : row.costCenter,
      SubAccountName: row.buNames.join(', ') || row.costCenter,
      ProviderName: 'Google Cloud',
      PublisherName: 'Google',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'closed-period-snapshot',
      SkuPriceId: 'closed-period-snapshot:cost-center',
      PricingCategory: 'Standard',
      PricingUnit: 'USD' as Focus12Record['PricingUnit'],
      PricingQuantity: cost,
      ListUnitPrice: 1,
      ListCost: cost,
      ContractedCost: cost,
      EffectiveCost: cost,
      BilledCost: cost,
      BillingCurrency: 'USD',
      Tags: JSON.stringify({
        cost_center: row.costCenter,
        bu_ids: row.buIds,
        bu_names: row.buNames,
        allocated_budget_usd: row.allocatedBudgetUsd,
        effective_budget_usd: row.effectiveBudgetUsd,
        snapshot_used: true,
        billing_month: billingMonth,
        locked_currency: lockedCurrency,
        locked_fx_rate: lockedFxRate,
      }),
    });
  }
  if (unattributedSpendUsd > 0) {
    const cost = Number(unattributedSpendUsd.toFixed(6));
    records.push({
      BillingPeriodStart: billingPeriodStart,
      BillingPeriodEnd: billingPeriodEnd,
      ChargePeriodStart: billingPeriodStart,
      ChargePeriodEnd: billingPeriodEnd,
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: orgId,
      BillingAccountName: orgName,
      SubAccountId: 'UNASSIGNED',
      SubAccountName: 'Unattributed Spend',
      ProviderName: 'Google Cloud',
      PublisherName: 'Google',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'closed-period-snapshot',
      SkuPriceId: 'closed-period-snapshot:unattributed',
      PricingCategory: 'Standard',
      PricingUnit: 'USD' as Focus12Record['PricingUnit'],
      PricingQuantity: cost,
      ListUnitPrice: 1,
      ListCost: cost,
      ContractedCost: cost,
      EffectiveCost: cost,
      BilledCost: cost,
      BillingCurrency: 'USD',
      Tags: JSON.stringify({
        cost_center: 'UNASSIGNED',
        snapshot_used: true,
        billing_month: billingMonth,
        locked_currency: lockedCurrency,
        locked_fx_rate: lockedFxRate,
      }),
    });
  }
  return records.sort((a, b) => b.EffectiveCost - a.EffectiveCost);
}

/** A model's part of all requests and of all spend in the period before this one. */
interface PreviousModelShare {
  modelId: string;
  displayName: string;
  requestCount: number;
  totalUsd: number;
  requestSharePct: number;
  spendSharePct: number;
}

type EfficiencyResponsePayload = FinOpsEfficiencyResponse & {
  previousModelShares: PreviousModelShare[];
  previousPeriod: { from: string; to: string } | null;
};

type EfficiencyRouteOutcome =
  | { status: 200; body: EfficiencyResponsePayload }
  | { status: 403 | 404; error: string; code: string };

type ChargebackResponsePayload = ChargebackReportResponse & {
  isClosedSnapshot: boolean;
  budgetsReflectCurrentConfig: boolean;
  summary: ChargebackReportResponse['summary'] & {
    orgCapUsd: number | null;
    orgRemainingUsd: number | null;
  };
};

type DigestResponsePayload = FinOpsDigestPayload & {
  degraded: boolean;
  dataUnavailable: boolean;
  dataUnavailableReason: string | null;
  sourceHealth: TelemetrySourceHealth[];
};

export function registerFinOpsRoutes(app: FastifyInstance, services: AppServices): void {
  const efficiencyCache = createScopedResponseCache<EfficiencyRouteOutcome>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );
  const chargebackCache = createScopedResponseCache<ChargebackResponsePayload>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );
  const digestCache = createScopedResponseCache<DigestResponsePayload>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );

  // -------------------------------------------------------------------------
  // 1. GET /api/v1/analytics/efficiency — Waste, Unit Economics, Pareto, Runaway & What-If Baseline
  // -------------------------------------------------------------------------
  app.get('/api/v1/analytics/efficiency', async (req, reply) => {
    const query = parseOrReply(FinOpsEfficiencyQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const cacheTargetPct = opsSettings.cacheTargetPct ?? 70;
    const runawayUsdThreshold = opsSettings.runawayHourlyUsdThreshold ?? 15;
    const runawayReqThreshold = opsSettings.runawayHourlyReqThreshold ?? 30;

    const {
      todayKey,
      sinceIso,
      untilIso,
      dayKeys,
      previousSinceIso,
      previousKeys,
      rangeStartDate,
      rangeEndDate,
    } = resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(authUser),
      scope: { scopeType: query.scopeType ?? null, scopeId: query.scopeId ?? null },
      period: {
        range: query.range,
        month: query.month ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayKey,
      source: query.source,
      provider: query.provider,
      modelId: query.modelId || null,
      clientSurface: query.clientSurface || null,
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        cacheTargetPct,
        runawayUsdThreshold,
        runawayReqThreshold,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
        defaultDowngradeModelId: opsSettings.defaultDowngradeModelId ?? null,
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    const outcome = await efficiencyCache.getOrLoad(
      cacheKey,
      async (): Promise<EfficiencyRouteOutcome> => {
    const fetchSinceIso = [sinceIso, previousSinceIso].sort()[0];
    const thirtyDaysAgoIso = new Date(now.getTime() - 30 * 86_400_000).toISOString();

    const [tree, catalog, allOrgUsers, activeTopups, expiredTopups, activePhase1Keys] =
      await Promise.all([
        buildHierarchyTree(services, { includeUsers: false, authUser }),
        services.repo.listModels(),
        services.repo.listUsers(),
        services.repo.listTopUpRequests({ status: 'approved' }),
        services.repo.listTopUpRequests({ status: 'expired' }),
        services.repo.listIssuedKeys({ activeOnly: true, authPhase: 'phase1_portal' }),
      ]);
    const allActiveOrgUsers = allOrgUsers.filter((u) => u.status === 'active');

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const orgById = new Map(tree.organizations.map((o) => [o.orgId, o]));
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );
    const userById = new Map(allActiveOrgUsers.map((u) => [u.userId, u] as const));
    const allUserById = new Map(allOrgUsers.map((u) => [u.userId, u] as const));

    // Role-based scope isolation (identical to /api/v1/analytics/usage)
    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId: string = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    let clamped = false;

    if (authUser?.role === 'team_manager') {
      if (scopeType === 'org' || scopeType === 'bu') {
        scopeType = 'team';
        scopeId = authUser.teamId;
        clamped = true;
      } else if (scopeType === 'team' && scopeId !== authUser.teamId) {
        return {
          status: 403,
          error: 'Team managers can only inspect efficiency analytics for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        };
      } else if (scopeType === 'user') {
        const target = userById.get(scopeId);
        if (!target || target.teamId !== authUser.teamId) {
          return {
            status: 403,
            error: 'Team managers can only inspect members of their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          };
        }
      }
    } else if (authUser?.role === 'bu_admin') {
      if (scopeType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
        clamped = true;
      } else if (scopeType === 'bu' && scopeId !== authUser.buId) {
        return {
          status: 403,
          error: 'BU admins can only inspect efficiency analytics for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        };
      } else if (scopeType === 'team' && teamById.get(scopeId)?.buId !== authUser.buId) {
        return {
          status: 403,
          error: 'BU admins can only inspect teams within their business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        };
      } else if (scopeType === 'user' && userById.get(scopeId)?.buId !== authUser.buId) {
        return {
          status: 403,
          error: 'BU admins can only inspect users within their business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        };
      }
    } else if (!query.scopeId) {
      if (scopeType === 'org') scopeId = primaryOrg?.orgId ?? 'org-enterprise';
      else if (scopeType === 'bu') scopeId = primaryOrg?.businessUnits[0]?.buId ?? '';
      else if (scopeType === 'team') scopeId = primaryOrg?.businessUnits[0]?.teams[0]?.teamId ?? '';
    }

    let scopeName = scopeId;
    if (scopeType === 'org') {
      const node = orgById.get(scopeId) ?? primaryOrg;
      if (node) {
        scopeId = node.orgId;
        scopeName = node.name;
      }
    } else if (scopeType === 'bu') {
      const node = buById.get(scopeId);
      if (!node) return { status: 404, error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' };
      scopeName = node.name;
    } else if (scopeType === 'team') {
      const node = teamById.get(scopeId);
      if (!node) return { status: 404, error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' };
      scopeName = node.name;
    } else {
      const node = userById.get(scopeId);
      if (!node) return { status: 404, error: `User '${scopeId}' not found`, code: 'NOT_FOUND' };
      scopeName = `${node.displayName} (${node.email})`;
    }

    const scopedAllUsers = allOrgUsers.filter((u) => {
      if (scopeType === 'user') return u.userId === scopeId;
      if (scopeType === 'team') return u.teamId === scopeId;
      if (scopeType === 'bu') return u.buId === scopeId;
      return true;
    });
    const scopedActiveUsers = scopedAllUsers.filter((u) => u.status === 'active');

    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
      modelId: query.modelId || undefined,
      clientSurface: query.clientSurface || undefined,
    };

    let signalsFailed = false;
    let burstsFailed = false;
    const signalFilter = { ...bucketFilter, sinceIso, untilIso };
    // The last 14 days of the period, which for a finished month end with that month.
    const burstEndMs = Math.min(now.getTime(), Date.parse(untilIso));
    const burstSinceIso = [sinceIso, new Date(burstEndMs - 14 * 86_400_000).toISOString()]
      .sort()
      .reverse()[0];
    const burstFilter = { ...bucketFilter, sinceIso: burstSinceIso, untilIso };

    const [unified, signalRows, rawBursts] = await Promise.all([
      fetchUnifiedTelemetry({
        services,
        opsSettings,
        users: scopedAllUsers,
        catalog,
        primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        source: query.source,
        windowKeys: dayKeys,
        fetchSinceIso,
        fetchUntilIso: untilIso,
        includeHeatmap: false,
        includeHourly: false,
        hourlySinceIso: sinceIso,
        filter: bucketFilter,
        providerFilter: query.provider,
        allowOrgWideLitellm: false,
        now,
      }),
      useBigQuery
        ? services.bqTelemetry.getEfficiencyAndFrictionSignals(signalFilter).catch(() => {
            signalsFailed = true;
            return [];
          })
        : services.repo.getEfficiencyAndFrictionSignals(signalFilter),
      useBigQuery
        ? services.bqTelemetry
            .getRunawayBurstOutliers(burstFilter, {
              minHourlyUsd: runawayUsdThreshold,
              minHourlyRequests: runawayReqThreshold,
              limit: 20,
            })
            .catch(() => {
              burstsFailed = true;
              return [];
            })
        : services.repo.getRunawayBurstOutliers(burstFilter, {
            minHourlyUsd: runawayUsdThreshold,
            minHourlyRequests: runawayReqThreshold,
            limit: 20,
          }),
    ]);

    const prevKeySet = new Set(previousKeys);

    // Aggregate model efficiency, effort tiers, daily unit economics, user spends & variance drivers
    let totalUsd = 0;
    let totalTokens = 0;
    let totalRequests = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let totalOutputCostUsd = 0;
    let totalThinkingCostUsd = 0;
    let prevTotalUsd = 0;
    let prevTotalTokens = 0;

    const modelAgg = new Map<
      string,
      {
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
      }
    >();
    const prevModelUsd = new Map<string, number>();
    const prevModelRequests = new Map<string, number>();
    let prevTotalRequests = 0;

    const effortAgg = new Map<
      EffortTier,
      { requestCount: number; totalTokens: number; thinkingTokens: number; totalUsd: number }
    >();

    const dailyAgg = new Map<
      string,
      {
        totalUsd: number;
        totalTokens: number;
        totalInputTokens: number;
        cachedTokens: number;
        outputCostUsd: number;
        thinkingCostUsd: number;
        requests: number;
        users: Set<string>;
      }
    >();
    for (const dk of dayKeys) {
      dailyAgg.set(dk, {
        totalUsd: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        cachedTokens: 0,
        outputCostUsd: 0,
        thinkingCostUsd: 0,
        requests: 0,
        users: new Set(),
      });
    }

    const scopedActiveIds = new Set(scopedActiveUsers.map((u) => u.userId));
    const userSpendMap = new Map<string, { usd: number; modelUsd: Map<string, number> }>();
    const curScopeDriverMap = new Map<string, { label: string; subtitle?: string | null; usd: number }>();
    const prevScopeDriverMap = new Map<string, number>();

    const childScopeType: ScopeType =
      scopeType === 'org' ? 'bu' : scopeType === 'bu' ? 'team' : 'user';
    let hasFallbackPricing = false;

    for (const b of unified.activeBuckets) {
      if (isEphemeralProbeBucket(b)) continue;
      const calc = computeUsageCost(b, catalogById);
      if (calc.hasFallbackPricing) {
        hasFallbackPricing = true;
      }

      const childKey =
        childScopeType === 'bu' ? b.buId : childScopeType === 'team' ? b.teamId : b.userId;

      if (prevKeySet.has(b.usageDate)) {
        prevTotalUsd += calc.totalUsd;
        prevTotalTokens += calc.totalTokens;
        prevModelUsd.set(
          calc.resolvedModel,
          (prevModelUsd.get(calc.resolvedModel) ?? 0) + calc.totalUsd,
        );
        prevTotalRequests += b.requestCount;
        prevModelRequests.set(
          calc.resolvedModel,
          (prevModelRequests.get(calc.resolvedModel) ?? 0) + b.requestCount,
        );
        if (childKey) {
          prevScopeDriverMap.set(childKey, (prevScopeDriverMap.get(childKey) ?? 0) + calc.totalUsd);
        }
      }

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;

      totalUsd += calc.totalUsd;
      totalTokens += calc.totalTokens;
      totalRequests += b.requestCount;
      totalInputTokens += calc.totalInputTokens;
      totalCachedTokens += calc.cachedInputTokens;
      totalOutputTokens += calc.outputTokens;
      totalThinkingTokens += calc.thinkingTokens;
      totalOutputCostUsd += calc.outputCostUsd;
      totalThinkingCostUsd += calc.thinkingCostUsd;

      const m = modelAgg.get(calc.resolvedModel) ?? {
        requestCount: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        inputCostUsd: 0,
        cachedInputCostUsd: 0,
        outputCostUsd: 0,
        thinkingCostUsd: 0,
        totalUsd: 0,
      };
      m.requestCount += b.requestCount;
      m.uncachedInputTokens += calc.uncachedInputTokens;
      m.cachedInputTokens += calc.cachedInputTokens;
      m.outputTokens += calc.outputTokens;
      m.thinkingTokens += calc.thinkingTokens;
      m.inputCostUsd += calc.inputCostUsd;
      m.cachedInputCostUsd += calc.cachedInputCostUsd;
      m.outputCostUsd += calc.outputCostUsd;
      m.thinkingCostUsd += calc.thinkingCostUsd;
      m.totalUsd += calc.totalUsd;
      modelAgg.set(calc.resolvedModel, m);

      const tier = extractEffortTier(b.requestedModel);
      const ef = effortAgg.get(tier) ?? {
        requestCount: 0,
        totalTokens: 0,
        thinkingTokens: 0,
        totalUsd: 0,
      };
      ef.requestCount += b.requestCount;
      ef.totalTokens += calc.totalTokens;
      ef.thinkingTokens += calc.thinkingTokens;
      ef.totalUsd += calc.totalUsd;
      effortAgg.set(tier, ef);

      const d = dailyAgg.get(b.usageDate);
      if (d) {
        d.totalUsd += calc.totalUsd;
        d.totalTokens += calc.totalTokens;
        d.totalInputTokens += calc.totalInputTokens;
        d.cachedTokens += calc.cachedInputTokens;
        d.outputCostUsd += calc.outputCostUsd;
        d.thinkingCostUsd += calc.thinkingCostUsd;
        d.requests += b.requestCount;
        if (b.userId && scopedActiveIds.has(b.userId)) d.users.add(b.userId);
      }

      if (b.userId) {
        const uAgg = userSpendMap.get(b.userId) ?? { usd: 0, modelUsd: new Map() };
        uAgg.usd += calc.totalUsd;
        uAgg.modelUsd.set(
          calc.resolvedModel,
          (uAgg.modelUsd.get(calc.resolvedModel) ?? 0) + calc.totalUsd,
        );
        userSpendMap.set(b.userId, uAgg);
      }

      if (childKey) {
        const existing = curScopeDriverMap.get(childKey);
        if (existing) {
          existing.usd += calc.totalUsd;
        } else {
          const label =
            childScopeType === 'bu'
              ? (buById.get(childKey)?.name ?? childKey)
              : childScopeType === 'team'
                ? (teamById.get(childKey)?.name ?? childKey)
                : (userById.get(childKey)?.displayName ?? b.userEmail ?? childKey);
          const subtitle =
            childScopeType === 'user' ? (userById.get(childKey)?.email ?? b.userEmail) : null;
          curScopeDriverMap.set(childKey, { label, subtitle, usd: calc.totalUsd });
        }
      }
    }

    // Map per-model long-context cliffs & HTTP friction signals
    const cliffByModel = new Map<string, { reqs: number; usd: number }>();
    let longContextCliffRequests = 0;
    let longContextCliffUsd = 0;
    let contextBloat100kRequests = 0;
    const frictionBreakdown = {
      modelArmor400: 0,
      policy403: 0,
      budget429: 0,
      disconnect499: 0,
      upstream5xx: 0,
    };

    for (const sig of signalRows) {
      if (isEphemeralProbeModel(sig.servedModel) || isEphemeralProbeModel(sig.requestedModel)) {
        continue;
      }
      const resolved = resolveModelAlias(sig.servedModel);
      const prov = inferProvider(resolved, catalogById);
      if (query.provider !== 'all' && prov !== query.provider) continue;

      contextBloat100kRequests += sig.over100kRequests;
      frictionBreakdown.modelArmor400 += sig.status400Count;
      frictionBreakdown.policy403 += sig.status403Count;
      frictionBreakdown.budget429 += sig.status429Count;
      frictionBreakdown.disconnect499 += sig.status499Count;
      frictionBreakdown.upstream5xx += sig.status5xxCount;

      const pricing = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
      const { requests, costUsd } = longContextUse(sig, pricing);
      if (requests > 0) {
        longContextCliffRequests += requests;
        longContextCliffUsd += costUsd;
        const prev = cliffByModel.get(resolved) ?? { reqs: 0, usd: 0 };
        prev.reqs += requests;
        prev.usd += costUsd;
        cliffByModel.set(resolved, prev);
      }
    }

    const frictionEventsCount =
      frictionBreakdown.modelArmor400 +
      frictionBreakdown.policy403 +
      frictionBreakdown.budget429 +
      frictionBreakdown.disconnect499 +
      frictionBreakdown.upstream5xx;

    // Build Model Efficiency Matrix + Missed Cache Opportunity
    let totalMissedCacheUsd = 0;
    const modelEfficiency: ModelEfficiencyRow[] = [];
    const curModelDriverMap = new Map<string, { label: string; subtitle?: string | null; usd: number }>();
    const whatIfModels: WhatIfModelBaseline[] = [];

    for (const [modelId, m] of modelAgg.entries()) {
      const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
      const provider = inferProvider(modelId, catalogById);
      const totalModelInput = m.uncachedInputTokens + m.cachedInputTokens;
      const totalModelTokens = totalModelInput + m.outputTokens + m.thinkingTokens;
      const cacheHitRatePct =
        totalModelInput > 0 ? Number(((m.cachedInputTokens / totalModelInput) * 100).toFixed(1)) : 0;
      const missedCache = computeMissedCacheOpportunityUsd({
        modelId,
        uncachedInputTokens: m.uncachedInputTokens,
        cachedInputTokens: m.cachedInputTokens,
        cacheTargetPct,
        pricingEntry: entry,
      });
      totalMissedCacheUsd += missedCache;

      const requestSharePct =
        totalRequests > 0 ? Number(((m.requestCount / totalRequests) * 100).toFixed(1)) : 0;
      const spendSharePct =
        totalUsd > 0 ? Number(((m.totalUsd / totalUsd) * 100).toFixed(1)) : 0;
      const spendToVolumeRatio =
        requestSharePct > 0 ? Number((spendSharePct / requestSharePct).toFixed(2)) : 0;
      const outPlusThinkUsd = m.outputCostUsd + m.thinkingCostUsd;
      const thinkingCostSharePct =
        outPlusThinkUsd > 0 ? Number(((m.thinkingCostUsd / outPlusThinkUsd) * 100).toFixed(1)) : 0;
      const thinkingToOutputRatio =
        m.outputTokens > 0 ? Number((m.thinkingTokens / m.outputTokens).toFixed(2)) : 0;
      const cliff = cliffByModel.get(modelId);

      modelEfficiency.push({
        modelId,
        displayName: entry?.displayName ?? modelId,
        provider,
        tier: entry?.tier ?? 'pro',
        requestCount: m.requestCount,
        requestSharePct,
        totalUsd: Number(m.totalUsd.toFixed(4)),
        spendSharePct,
        spendToVolumeRatio,
        totalTokens: Math.round(totalModelTokens),
        effectiveUsdPer1mTokens:
          totalModelTokens > 0 ? Number(((m.totalUsd / totalModelTokens) * 1_000_000).toFixed(2)) : 0,
        cacheHitRatePct,
        missedCacheSavingsUsd: Number(missedCache.toFixed(4)),
        thinkingTokens: Math.round(m.thinkingTokens),
        thinkingCostUsd: Number(m.thinkingCostUsd.toFixed(4)),
        thinkingCostSharePct,
        thinkingToOutputRatio,
        avgInputTokens: m.requestCount > 0 ? Math.round(totalModelInput / m.requestCount) : 0,
        longContextRequests: cliff?.reqs ?? 0,
        longContextCostUsd: Number((cliff?.usd ?? 0).toFixed(4)),
      });

      curModelDriverMap.set(modelId, {
        label: entry?.displayName ?? modelId,
        subtitle: provider,
        usd: m.totalUsd,
      });

      whatIfModels.push({
        modelId,
        displayName: entry?.displayName ?? modelId,
        tier: entry?.tier ?? 'pro',
        requestCount: m.requestCount,
        uncachedInputTokens: Math.round(m.uncachedInputTokens),
        cachedInputTokens: Math.round(m.cachedInputTokens),
        outputTokens: Math.round(m.outputTokens),
        thinkingTokens: Math.round(m.thinkingTokens),
        inputCostUsd: Number(m.inputCostUsd.toFixed(6)),
        cachedInputCostUsd: Number(m.cachedInputCostUsd.toFixed(6)),
        outputCostUsd: Number(m.outputCostUsd.toFixed(6)),
        thinkingCostUsd: Number(m.thinkingCostUsd.toFixed(6)),
        totalUsd: Number(m.totalUsd.toFixed(6)),
        inputUsdPer1m: entry?.inputUsdPer1m ?? 2.0,
        cachedInputUsdPer1m: entry?.cachedInputUsdPer1m ?? 0.2,
        outputUsdPer1m: entry?.outputUsdPer1m ?? 10.0,
        thinkingOutputUsdPer1m:
          entry && entry.thinkingOutputUsdPer1m > 0
            ? entry.thinkingOutputUsdPer1m
            : (entry?.outputUsdPer1m ?? 10.0),
      });
    }
    modelEfficiency.sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount);

    const effortOrder: EffortTier[] = ['xhigh', 'high', 'medium', 'low', 'default'];
    const effortBreakdown: EffortTierRow[] = effortOrder
      .map((tier) => {
        const ef = effortAgg.get(tier);
        if (!ef || ef.requestCount === 0) return null;
        return {
          tier,
          label: EFFORT_TIER_LABELS[tier],
          requestCount: ef.requestCount,
          totalTokens: Math.round(ef.totalTokens),
          thinkingTokens: Math.round(ef.thinkingTokens),
          totalUsd: Number(ef.totalUsd.toFixed(4)),
          sharePct: totalUsd > 0 ? Number(((ef.totalUsd / totalUsd) * 100).toFixed(1)) : 0,
        };
      })
      .filter((x): x is EffortTierRow => x !== null);

    // Daily Unit Economics Series
    const unitEconomicsDaily: UnitEconomicsDailyPoint[] = dayKeys.map((dk) => {
      const d = dailyAgg.get(dk)!;
      const outThink = d.outputCostUsd + d.thinkingCostUsd;
      const activeU = d.users.size;
      return {
        date: dk,
        usdPer1mTokens:
          d.totalTokens > 0 ? Number(((d.totalUsd / d.totalTokens) * 1_000_000).toFixed(2)) : 0,
        cacheHitRatePct:
          d.totalInputTokens > 0
            ? Number(((d.cachedTokens / d.totalInputTokens) * 100).toFixed(1))
            : 0,
        thinkingCostSharePct:
          outThink > 0 ? Number(((d.thinkingCostUsd / outThink) * 100).toFixed(1)) : 0,
        usdPerActiveDev: activeU > 0 ? Number((d.totalUsd / activeU).toFixed(2)) : 0,
        usdPerRequest: d.requests > 0 ? Number((d.totalUsd / d.requests).toFixed(4)) : 0,
        activeUsers: activeU,
        totalUsd: Number(d.totalUsd.toFixed(4)),
        totalTokens: Math.round(d.totalTokens),
        requests: d.requests,
      };
    });

    // Pareto Concentration & Top Outlier Users
    const activeUserSpends: number[] = [];
    let activeUsersWithEventsCount = 0;
    for (const [uid, uAgg] of userSpendMap.entries()) {
      if (scopedActiveIds.has(uid)) {
        activeUsersWithEventsCount += 1;
        if (uAgg.usd > 0) {
          activeUserSpends.push(uAgg.usd);
        }
      }
    }
    const concentration = computeSpendConcentration(activeUserSpends);

    const topOutlierUsers = Array.from(userSpendMap.entries())
      .filter(([uid, uAgg]) => scopedActiveIds.has(uid) && uAgg.usd > 0)
      .sort((a, b) => b[1].usd - a[1].usd)
      .slice(0, 5)
      .map(([uid, uAgg]) => {
        const u = userById.get(uid);
        let topModel: string | null = null;
        let topUsd = -1;
        for (const [mId, mUsd] of uAgg.modelUsd.entries()) {
          if (mUsd > topUsd) {
            topUsd = mUsd;
            topModel = catalogById.get(mId)?.displayName ?? mId;
          }
        }
        return {
          userId: uid,
          displayName: u?.displayName ?? uid,
          email: u?.email ?? uid,
          teamName: u ? (teamById.get(u.teamId)?.name ?? u.teamId) : '',
          spendUsd: Number(uAgg.usd.toFixed(2)),
          multipleOfMedian:
            concentration.medianUserSpendUsd > 0
              ? Number((uAgg.usd / concentration.medianUserSpendUsd).toFixed(1))
              : 1,
          topModel,
        };
      });

    // Runaway Burst Events
    const runawayBursts: RunawayBurstEvent[] = rawBursts
      .filter((rb) => !isEphemeralProbeModel(rb.topModel))
      .map((rb) => {
      const reasons: RunawayTriggerReason[] = [];
      if (rb.spendUsd >= runawayUsdThreshold) reasons.push('hourly_spend');
      if (rb.requestCount >= runawayReqThreshold) reasons.push('hourly_requests');
      if (rb.avgInputTokens >= 120_000 && rb.requestCount >= 5) reasons.push('context_bloat');
      if (rb.errorCount >= 15) reasons.push('retry_storm');
      const u = userById.get(rb.userId);
      return {
        userId: rb.userId,
        userEmail: rb.userEmail || u?.email || rb.userId,
        displayName: u?.displayName ?? rb.userEmail ?? rb.userId,
        buId: rb.buId,
        buName: buById.get(rb.buId)?.name ?? rb.buId,
        teamId: rb.teamId,
        teamName: teamById.get(rb.teamId)?.name ?? rb.teamId,
        hourIso: rb.hourIso,
        requestCount: rb.requestCount,
        spendUsd: rb.spendUsd,
        avgInputTokens: rb.avgInputTokens,
        errorCount: rb.errorCount,
        topModel: catalogById.get(resolveModelAlias(rb.topModel))?.displayName ?? rb.topModel,
        triggerReasons: reasons.length > 0 ? reasons : ['hourly_spend'],
        sampleTraceId: rb.sampleTraceId,
      };
    });

    // Variance Attribution
    const totalDeltaUsd = Number((totalUsd - prevTotalUsd).toFixed(4));
    const totalDeltaPct =
      prevTotalUsd > 0 ? Number(((totalDeltaUsd / prevTotalUsd) * 100).toFixed(1)) : null;
    const varianceAttribution = {
      currentPeriodUsd: Number(totalUsd.toFixed(4)),
      previousPeriodUsd: Number(prevTotalUsd.toFixed(4)),
      totalDeltaUsd,
      totalDeltaPct,
      topScopeDrivers: computeSpendDrivers(curScopeDriverMap, prevScopeDriverMap, 5),
      topModelDrivers: computeSpendDrivers(curModelDriverMap, prevModelUsd, 5),
      topOutlierUsers,
    };

    // Deterministic Optimization Recommendations (real under-utilized pools, chronic top-ups & idle keys)
    const periodDays = Math.max(1, dayKeys.length);
    const monthlyMultiplier =
      query.month || query.range === 'last_month' || query.range === '30d'
        ? 1
        : Number((30 / periodDays).toFixed(3));

    const underUtilizedScopes: Array<{
      scopeType: ScopeType;
      scopeId: string;
      scopeName: string;
      allocatedUsd: number;
      utilizationPct: number;
    }> = [];
    if (scopeType === 'org' && primaryOrg) {
      for (const bu of primaryOrg.businessUnits) {
        if (!bu.policy.monthlyUncapped && bu.effectiveLimitUsd >= 100 && bu.utilizationPct < 25) {
          underUtilizedScopes.push({
            scopeType: 'bu',
            scopeId: bu.buId,
            scopeName: bu.name,
            allocatedUsd: bu.effectiveLimitUsd,
            utilizationPct: bu.utilizationPct,
          });
        }
      }
    } else if (scopeType === 'bu') {
      const bu = buById.get(scopeId);
      for (const tm of bu?.teams ?? []) {
        if (!tm.policy.monthlyUncapped && tm.effectiveLimitUsd >= 50 && tm.utilizationPct < 25) {
          underUtilizedScopes.push({
            scopeType: 'team',
            scopeId: tm.teamId,
            scopeName: tm.name,
            allocatedUsd: tm.effectiveLimitUsd,
            utilizationPct: tm.utilizationPct,
          });
        }
      }
    }

    const recentApprovedByScope = new Map<
      string,
      { scopeType: ScopeType; scopeId: string; scopeName: string; count: number; totalUsd: number }
    >();
    const topupBelongsToCallerScope = (t: { scopeType: string; scopeId: string }): boolean => {
      if (scopeType === 'org') return true;
      if (scopeType === 'bu') {
        if (t.scopeType === 'bu') return t.scopeId === scopeId;
        if (t.scopeType === 'team') return teamById.get(t.scopeId)?.buId === scopeId;
        if (t.scopeType === 'user') return allUserById.get(t.scopeId)?.buId === scopeId;
        return false;
      }
      if (scopeType === 'team') {
        if (t.scopeType === 'team') return t.scopeId === scopeId;
        if (t.scopeType === 'user') return allUserById.get(t.scopeId)?.teamId === scopeId;
        return false;
      }
      // scopeType === 'user'
      return t.scopeType === 'user' && t.scopeId === scopeId;
    };
    // An expired top-up was approved too, so both count towards "needed N top-ups in 30 days".
    for (const t of [...activeTopups, ...expiredTopups]) {
      if (t.createdAt < thirtyDaysAgoIso) continue;
      if (!topupBelongsToCallerScope(t)) continue;
      const key = `${t.scopeType}:${t.scopeId}`;
      const prev = recentApprovedByScope.get(key) ?? {
        scopeType: t.scopeType as ScopeType,
        scopeId: t.scopeId,
        scopeName: t.scopeName,
        count: 0,
        totalUsd: 0,
      };
      prev.count += 1;
      prev.totalUsd += t.approvedUsd ?? t.requestedUsd;
      recentApprovedByScope.set(key, prev);
    }
    const chronicTopUpScopes = Array.from(recentApprovedByScope.values())
      .filter((x) => x.count >= 2)
      .sort((a, b) => b.count - a.count)
      .map((x) => ({
        scopeType: x.scopeType,
        scopeId: x.scopeId,
        scopeName: x.scopeName,
        approvedCount: x.count,
        avgRequestedUsd: Number((x.totalUsd / x.count).toFixed(2)),
      }));

    const idlePhase1KeysCount = activePhase1Keys.filter((k) => {
      if (!scopedActiveIds.has(k.userId)) return false;
      return (userSpendMap.get(k.userId)?.usd ?? 0) === 0;
    }).length;

    const cacheHitRatePct =
      totalInputTokens > 0 ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(1)) : 0;
    const outPlusThinkTotalUsd = totalOutputCostUsd + totalThinkingCostUsd;
    const thinkingCostSharePct =
      outPlusThinkTotalUsd > 0
        ? Number(((totalThinkingCostUsd / outPlusThinkTotalUsd) * 100).toFixed(1))
        : 0;
    const thinkingToOutputRatio =
      totalOutputTokens > 0 ? Number((totalThinkingTokens / totalOutputTokens).toFixed(2)) : 0;

    const recommendations = generateFinOpsRecommendations({
      scopeType,
      scopeId,
      scopeName,
      monthlyMultiplier,
      cacheTargetPct,
      totalUsd,
      totalRequests,
      cacheHitRatePct,
      missedCacheOpportunityUsd: totalMissedCacheUsd,
      thinkingTaxUsd: totalThinkingCostUsd,
      thinkingCostSharePct,
      longContextCliffRequests,
      longContextCliffUsd,
      modelEfficiency,
      runawayBursts,
      underUtilizedScopes,
      chronicTopUpScopes,
      idlePhase1KeysCount,
      displayCurrency: opsSettings.displayCurrency ?? 'USD',
      exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
      models: catalog,
      defaultDowngradeModelId: opsSettings.defaultDowngradeModelId ?? null,
    });

    // What-If Simulator Real Baseline (dynamically derived from live catalog — zero hardcoded IDs)
    const defaultEconomyPick = pickCheapestEconomyModel(catalog);
    const configuredDowngradeId = opsSettings.defaultDowngradeModelId
      ? resolveModelAlias(opsSettings.defaultDowngradeModelId)
      : null;
    const targetEconomyModels = catalog
      .filter((m) => {
        if (!m.enabled || (m.lifecycleStatus ?? 'active') !== 'active') return false;
        if (m.tier === 'flash' || m.tier === 'flash_lite') return true;
        if (defaultEconomyPick && m.modelId === defaultEconomyPick.modelId) return true;
        if (
          configuredDowngradeId &&
          (m.modelId === opsSettings.defaultDowngradeModelId ||
            resolveModelAlias(m.modelId) === configuredDowngradeId)
        ) {
          return true;
        }
        return false;
      })
      .sort((a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m)
      .map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        inputUsdPer1m: m.inputUsdPer1m,
        cachedInputUsdPer1m: m.cachedInputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        thinkingOutputUsdPer1m:
          m.thinkingOutputUsdPer1m > 0 ? m.thinkingOutputUsdPer1m : m.outputUsdPer1m,
      }));

    const whatIfBaseline: WhatIfBaseline = {
      periodDays,
      monthlyMultiplier,
      currentMonthlyRunRateUsd: Number((totalUsd * monthlyMultiplier).toFixed(2)),
      currentCacheHitRatePct: cacheHitRatePct,
      currentThinkingCostUsd: Number((totalThinkingCostUsd * monthlyMultiplier).toFixed(2)),
      currentFrontierUsd: Number(
        (
          modelEfficiency
            .filter((m) => m.tier === 'frontier' || m.tier === 'pro')
            .reduce((s, m) => s + m.totalUsd, 0) * monthlyMultiplier
        ).toFixed(2),
      ),
      activeUsersCount: activeUsersWithEventsCount,
      activeUserMonthlySpendsUsd: activeUserSpends
        .map((v) => Number((v * monthlyMultiplier).toFixed(2)))
        .sort((a, b) => b - a),
      models: whatIfModels,
      targetEconomyModels,
    };

    const blendedUsdPer1mTokens =
      totalTokens > 0 ? Number(((totalUsd / totalTokens) * 1_000_000).toFixed(2)) : 0;
    const previousBlendedUsdPer1mTokens =
      prevTotalTokens > 0 ? Number(((prevTotalUsd / prevTotalTokens) * 1_000_000).toFixed(2)) : null;

    const share = (part: number, whole: number) =>
      whole > 0 ? Number(((100 * part) / whole).toFixed(1)) : 0;
    const previousModelShares: PreviousModelShare[] = [...prevModelRequests]
      .filter(([, requests]) => requests > 0)
      .map(([modelId, requestCount]) => ({
        modelId,
        displayName: catalogById.get(modelId)?.displayName ?? modelId,
        requestCount,
        totalUsd: Number((prevModelUsd.get(modelId) ?? 0).toFixed(4)),
        requestSharePct: share(requestCount, prevTotalRequests),
        spendSharePct: share(prevModelUsd.get(modelId) ?? 0, prevTotalUsd),
      }));

    const response: EfficiencyResponsePayload = {
      previousModelShares,
      previousPeriod:
        previousKeys.length > 0
          ? { from: previousKeys[0], to: previousKeys[previousKeys.length - 1] }
          : null,
      generatedAt: now.toISOString(),
      timezone: timeZone,
      source: useBigQuery ? 'bigquery' : 'sql',
      range: query.range,
      month: query.month ?? null,
      scope: { scopeType, scopeId, scopeName, clamped },
      thresholds: {
        cacheTargetPct,
        runawayHourlyUsdThreshold: runawayUsdThreshold,
        runawayHourlyReqThreshold: runawayReqThreshold,
      },
      kpis: {
        blendedUsdPer1mTokens,
        previousBlendedUsdPer1mTokens,
        thinkingTaxUsd: Number(totalThinkingCostUsd.toFixed(4)),
        thinkingCostSharePct,
        thinkingToOutputRatio,
        cacheHitRatePct,
        missedCacheOpportunityUsd: Number(totalMissedCacheUsd.toFixed(4)),
        longContextCliffRequests,
        longContextCliffUsd: Number(longContextCliffUsd.toFixed(4)),
        contextBloat100kRequests,
        frictionEventsCount,
        frictionBreakdown,
      },
      modelEfficiency,
      effortBreakdown,
      unitEconomicsDaily,
      concentration,
      runawayBursts,
      varianceAttribution,
      recommendations,
      whatIfBaseline,
      degraded: unified.degraded || signalsFailed || burstsFailed,
      dataUnavailable: unified.dataUnavailable,
      dataUnavailableReason: unified.dataUnavailableReason,
      sourceHealth: unified.sourceHealth,
      ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
    };

    return { status: 200, body: response };
      },
      {
        shouldCache: (res) =>
          res.status === 200 && !res.body.degraded && !res.body.dataUnavailable,
      },
    );
    if (outcome.status !== 200) {
      return reply.code(outcome.status).send({ error: outcome.error, code: outcome.code });
    }
    return outcome.body;
  });

  // -------------------------------------------------------------------------
  // 2. GET /api/v1/analytics/chargeback — Cost-Center BvA & FOCUS 1.2 Preview
  // -------------------------------------------------------------------------
  app.get('/api/v1/analytics/chargeback', async (req, reply) => {
    const query = parseOrReply(ChargebackQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const {
      todayKey,
      sinceIso,
      untilIso,
      dayKeys,
      rangeStartDate,
      rangeEndDate,
      billingPeriodStart,
      billingPeriodEnd,
    } = resolveBillingWindow(query, now, timeZone, billingCycleStartDay);

    const currentBillingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const singleMonth = resolveSingleBillingMonthForWindow({
      range: query.range,
      month: query.month,
      rangeStartDate,
      rangeEndDate,
      currentBillingMonth,
      billingCycleStartDay,
    });
    const closure = singleMonth
      ? await services.repo.getBillingPeriodClosure(singleMonth.billingMonth)
      : null;
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(authUser),
      scope: { scopeType: query.scopeType ?? null, scopeId: query.scopeId ?? null },
      period: {
        range: query.range,
        month: query.month ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayKey,
      billingMonth: singleMonth?.billingMonth ?? null,
      closureStatus: closure?.status ?? 'open',
      closureUpdatedAt: closure?.updatedAt ?? null,
      closureHasSnapshot: Boolean(closure?.snapshot),
      source: query.source,
      provider: query.provider,
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser ?? 30,
        seatPriceConfirmed: Boolean(opsSettings.seatPriceConfirmed),
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    return chargebackCache.getOrLoad(
      cacheKey,
      async (): Promise<ChargebackResponsePayload> => {
    const isLocked = closure?.status === 'locked';
    const lockedDisplayCurrency: DisplayCurrency | null = isLocked
      ? (closure.frozenCurrency ?? closure.snapshot?.displayCurrency ?? null)
      : null;
    const lockedExchangeRate: number | null = isLocked
      ? (closure.frozenFxRate ?? closure.snapshot?.exchangeRateToUsd ?? null)
      : null;
    const canTrySnapshot =
      isLocked &&
      Boolean(closure?.snapshot) &&
      query.source === 'all' &&
      query.provider === 'all';

    const tree = await buildHierarchyTree(services, { includeUsers: false, authUser });
    const primaryOrg = tree.organizations[0];
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );

    let scopeType: 'org' | 'bu' | 'team' = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    if (authUser?.role === 'team_manager') {
      scopeType = 'team';
      scopeId = authUser.teamId;
    } else if (authUser?.role === 'bu_admin') {
      if (scopeType === 'team' && teamById.get(scopeId)?.buId === authUser.buId) {
        scopeType = 'team';
      } else {
        scopeType = 'bu';
        scopeId = authUser.buId;
      }
    }

    const scopeName =
      scopeType === 'team'
        ? (teamById.get(scopeId)?.name ?? scopeId)
        : scopeType === 'bu'
          ? (buById.get(scopeId)?.name ?? scopeId)
          : (primaryOrg?.name ?? 'Enterprise Organization');

    const snapshotSelection =
      canTrySnapshot && closure?.snapshot
        ? selectClosedSnapshotRowsForScope(closure.snapshot, scopeType, scopeId)
        : null;

    if (canTrySnapshot && closure?.snapshot && snapshotSelection?.eligible && singleMonth) {
      const snap: BillingPeriodClosureSnapshot = closure.snapshot;
      let sumAllocated = 0;
      let sumTopups = 0;
      let sumEffective = 0;
      let sumActual = 0;
      let strandedBudgetUsd = 0;
      let underUtilizedCount = 0;
      let constrainedCount = 0;

      const snapshotCostCenterRows: CostCenterBvaRow[] = snapshotSelection.rows
        .map((row) => {
          const topUpsGrantedUsd = row.topUpsGrantedUsd ?? 0;
          sumAllocated += row.allocatedBudgetUsd;
          sumTopups += topUpsGrantedUsd;
          sumEffective += row.effectiveBudgetUsd;
          sumActual += row.actualSpendUsd;

          if (row.allocationHealth === 'constrained') {
            constrainedCount += 1;
          } else if (row.allocationHealth === 'under_utilized') {
            underUtilizedCount += 1;
            strandedBudgetUsd += Math.max(0, row.effectiveBudgetUsd - row.actualSpendUsd);
          }

          const variancePct =
            row.variancePct !== undefined
              ? row.variancePct
              : row.effectiveBudgetUsd > 0
                ? Number(((row.varianceUsd / row.effectiveBudgetUsd) * 100).toFixed(1))
                : null;

          return {
            costCenter: row.costCenter,
            buIds: [...row.buIds],
            buNames: [...row.buNames],
            provisionedUsers: row.provisionedUsers ?? 0,
            activeUsers: row.activeUsers ?? 0,
            allocatedBudgetUsd: Number(row.allocatedBudgetUsd.toFixed(2)),
            topUpsGrantedUsd: Number(topUpsGrantedUsd.toFixed(2)),
            effectiveBudgetUsd: Number(row.effectiveBudgetUsd.toFixed(2)),
            actualSpendUsd: Number(row.actualSpendUsd.toFixed(4)),
            varianceUsd: Number(row.varianceUsd.toFixed(2)),
            variancePct,
            utilizationPct: row.utilizationPct,
            allocationHealth: row.allocationHealth,
            paygVsSeatsSavingsUsd: row.paygVsSeatsSavingsUsd ?? null,
            cacheSavingsUsd: Number((row.cacheSavingsUsd ?? 0).toFixed(2)),
            downgradeSavingsUsd: Number((row.downgradeSavingsUsd ?? 0).toFixed(2)),
          };
        })
        .sort(
          (a, b) =>
            b.actualSpendUsd - a.actualSpendUsd || b.effectiveBudgetUsd - a.effectiveBudgetUsd,
        );

      const unallocatedDirectVertexUsd =
        scopeType === 'org' ? Number((snap.unattributedSpendUsd ?? 0).toFixed(4)) : 0;
      const totalAllocated =
        scopeType === 'org' && snap.totalAllocatedBudgetUsd !== undefined
          ? snap.totalAllocatedBudgetUsd
          : sumAllocated;
      const totalTopups =
        scopeType === 'org' && snap.totalTopUpsGrantedUsd !== undefined
          ? snap.totalTopUpsGrantedUsd
          : sumTopups;
      const totalEffective = scopeType === 'org' ? snap.totalBudgetUsd : sumEffective;
      const totalActual =
        scopeType === 'org' ? snap.totalSpendUsd : sumActual;

      const snapshotFocusRows = buildFocus12RecordsFromSnapshot({
        rows: snapshotSelection.rows,
        unattributedSpendUsd: unallocatedDirectVertexUsd,
        billingMonth: singleMonth.billingMonth,
        billingPeriodStart,
        billingPeriodEnd,
        orgId: primaryOrg?.orgId ?? 'org-enterprise',
        orgName: primaryOrg?.name ?? 'Enterprise Organization',
        lockedCurrency: lockedDisplayCurrency ?? 'USD',
        lockedFxRate: lockedExchangeRate ?? 1,
      });

      return {
        generatedAt: now.toISOString(),
        timezone: timeZone,
        billingPeriodStart,
        billingPeriodEnd,
        range: query.range,
        month: query.month ?? null,
        scope: { scopeType, scopeId, scopeName },
        summary: {
          totalAllocatedBudgetUsd: Number(totalAllocated.toFixed(2)),
          totalTopUpsGrantedUsd: Number(totalTopups.toFixed(2)),
          totalEffectiveBudgetUsd: Number(totalEffective.toFixed(2)),
          totalActualSpendUsd: Number(totalActual.toFixed(4)),
          netVarianceUsd: Number((totalActual - totalEffective).toFixed(2)),
          strandedBudgetUsd: Number(strandedBudgetUsd.toFixed(2)),
          underUtilizedCount,
          constrainedCount,
          unallocatedDirectVertexUsd,
          totalFocusRows: snapshotFocusRows.length,
          orgCapUsd: null,
          orgRemainingUsd: null,
        },
        costCenterRows: snapshotCostCenterRows,
        focusPreview: snapshotFocusRows.slice(0, 20) as unknown as Focus12Record[],
        lockedDisplayCurrency,
        lockedExchangeRate,
        snapshotUsed: true,
        isClosedSnapshot: true,
        budgetsReflectCurrentConfig: false,
        degraded: false,
        dataUnavailable: false,
        dataUnavailableReason: null,
      };
    }

    const [catalog, allOrgUsers, pricingHistory, commitmentPools, deletedBuLabels] =
      await Promise.all([
        services.repo.listModels(),
        services.repo.listUsers(),
        services.repo.listModelPricingHistory(),
        services.repo.listCommitmentPools({ status: 'active' }),
        services.repo.listDeletedBuLabels(),
      ]);

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const deletedBuById = new Map(
      deletedBuLabels.map((d) => [d.buId, d] as const),
    );

    const visibleBus =
      scopeType === 'bu'
        ? (primaryOrg?.businessUnits.filter((b) => b.buId === scopeId) ?? [])
        : scopeType === 'team'
          ? (primaryOrg?.businessUnits.filter((b) =>
              b.teams.some((t) => t.teamId === scopeId),
            ) ?? [])
          : (primaryOrg?.businessUnits ?? []);

    const scopedAllUsers = allOrgUsers.filter((u) =>
      scopeType === 'team'
        ? u.teamId === scopeId
        : scopeType === 'bu'
          ? u.buId === scopeId
          : true,
    );
    const scopedUsers = scopedAllUsers.filter((u) => u.status === 'active');

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedAllUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: dayKeys,
      fetchSinceIso: sinceIso,
      fetchUntilIso: untilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      filter: {
        orgId: scopeType === 'org' ? scopeId : undefined,
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
      },
      providerFilter: query.provider,
      allowOrgWideLitellm: false,
      now,
    });

    const nonProbeBuckets = unified.activeBuckets.filter((b) => !isEphemeralProbeBucket(b));
    const scopedActiveBuckets =
      scopeType === 'team'
        ? nonProbeBuckets.filter((b) => b.teamId === scopeId)
        : scopeType === 'bu'
          ? nonProbeBuckets.filter((b) => b.buId === scopeId)
          : nonProbeBuckets;

    const buSpend = new Map<
      string,
      {
        usd: number;
        cacheSaved: number;
        dgSaved: number;
        activeUsers: Set<string>;
      }
    >();
    const teamSpend = new Map<
      string,
      {
        usd: number;
        cacheSaved: number;
        dgSaved: number;
        activeUsers: Set<string>;
      }
    >();
    let unallocatedDirectVertexUsd = 0;
    let chargebackHasFallbackPricing = false;

    for (const b of scopedActiveBuckets) {
      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;
      const calc = computeUsageCost(b, catalogById);
      if (calc.hasFallbackPricing) {
        chargebackHasFallbackPricing = true;
      }
      if (scopeType === 'team') {
        const prevT = teamSpend.get(b.teamId) ?? {
          usd: 0,
          cacheSaved: 0,
          dgSaved: 0,
          activeUsers: new Set(),
        };
        prevT.usd += calc.totalUsd;
        prevT.cacheSaved += calc.cacheSavingsUsd;
        prevT.dgSaved += calc.downgradeSavingsUsd;
        if (b.userId) prevT.activeUsers.add(b.userId);
        teamSpend.set(b.teamId, prevT);
        continue;
      }
      if (!buById.has(b.buId) && !deletedBuById.has(b.buId)) {
        unallocatedDirectVertexUsd += calc.totalUsd;
        continue;
      }
      const prev = buSpend.get(b.buId) ?? {
        usd: 0,
        cacheSaved: 0,
        dgSaved: 0,
        activeUsers: new Set(),
      };
      prev.usd += calc.totalUsd;
      prev.cacheSaved += calc.cacheSavingsUsd;
      prev.dgSaved += calc.downgradeSavingsUsd;
      if (b.userId) prev.activeUsers.add(b.userId);
      buSpend.set(b.buId, prev);
    }

    const provByBu = new Map<string, Set<string>>();
    const provByTeam = new Map<string, Set<string>>();
    for (const u of scopedUsers) {
      let s = provByBu.get(u.buId);
      if (!s) {
        s = new Set();
        provByBu.set(u.buId, s);
      }
      s.add(u.userId);
      let ts = provByTeam.get(u.teamId);
      if (!ts) {
        ts = new Set();
        provByTeam.set(u.teamId, ts);
      }
      ts.add(u.userId);
    }

    const monthFraction = getMonthFraction({
      range: query.range,
      month: query.month,
      dayCount: dayKeys.length,
      billingMonth: getMonthKey(now, timeZone, billingCycleStartDay),
      billingCycleStartDay,
    });

    // Group BUs (or single Team when team-clamped) by Cost Center
    const ccGroups = new Map<
      string,
      {
        buIds: string[];
        buNames: string[];
        provisionedUsers: number;
        activeUsers: number;
        allocatedBudgetUsd: number;
        topUpsGrantedUsd: number;
        effectiveBudgetUsd: number;
        actualSpendUsd: number;
        cacheSavingsUsd: number;
        downgradeSavingsUsd: number;
        hasUncapped: boolean;
      }
    >();

    if (scopeType === 'team') {
      const targetTeam = teamById.get(scopeId);
      const parentBu = targetTeam ? buById.get(targetTeam.buId) : undefined;
      if (targetTeam) {
        const cc = (parentBu?.costCenter ?? '').trim() || 'UNASSIGNED';
        const provSet = provByTeam.get(targetTeam.teamId) ?? new Set();
        const sp = teamSpend.get(targetTeam.teamId);
        let actCount = 0;
        if (sp) {
          for (const uid of sp.activeUsers) {
            if (provSet.has(uid)) actCount += 1;
          }
        }
        ccGroups.set(cc, {
          buIds: [targetTeam.buId],
          buNames: [targetTeam.name],
          provisionedUsers: provSet.size,
          activeUsers: actCount,
          allocatedBudgetUsd: targetTeam.baseLimitUsd,
          topUpsGrantedUsd: targetTeam.activeTopupUsd,
          effectiveBudgetUsd: targetTeam.effectiveLimitUsd,
          actualSpendUsd: sp?.usd ?? 0,
          cacheSavingsUsd: sp?.cacheSaved ?? 0,
          downgradeSavingsUsd: sp?.dgSaved ?? 0,
          hasUncapped: Boolean(targetTeam.policy.monthlyUncapped),
        });
      }
    } else {
      for (const bu of visibleBus) {
        const cc = (bu.costCenter ?? '').trim() || 'UNASSIGNED';
        const provSet = provByBu.get(bu.buId) ?? new Set();
        const sp = buSpend.get(bu.buId);
        let actCount = 0;
        if (sp) {
          for (const uid of sp.activeUsers) {
            if (provSet.has(uid)) actCount += 1;
          }
        }
        const prev = ccGroups.get(cc) ?? {
          buIds: [],
          buNames: [],
          provisionedUsers: 0,
          activeUsers: 0,
          allocatedBudgetUsd: 0,
          topUpsGrantedUsd: 0,
          effectiveBudgetUsd: 0,
          actualSpendUsd: 0,
          cacheSavingsUsd: 0,
          downgradeSavingsUsd: 0,
          hasUncapped: false,
        };
        prev.buIds.push(bu.buId);
        prev.buNames.push(bu.name);
        prev.provisionedUsers += provSet.size;
        prev.activeUsers += actCount;
        prev.allocatedBudgetUsd += bu.baseLimitUsd;
        prev.topUpsGrantedUsd += bu.activeTopupUsd;
        prev.effectiveBudgetUsd += bu.effectiveLimitUsd;
        prev.actualSpendUsd += sp?.usd ?? 0;
        prev.cacheSavingsUsd += sp?.cacheSaved ?? 0;
        prev.downgradeSavingsUsd += sp?.dgSaved ?? 0;
        if (bu.policy.monthlyUncapped) prev.hasUncapped = true;
        ccGroups.set(cc, prev);
      }

      // Preserve historical spend of deleted BUs under their archived BU name & Cost Center
      if (scopeType === 'org') {
        for (const [buId, sp] of buSpend.entries()) {
          if (buById.has(buId)) continue;
          const archived = deletedBuById.get(buId);
          if (!archived || sp.usd <= 0) continue;
          const cc = (archived.costCenter ?? '').trim() || 'UNASSIGNED';
          const prev = ccGroups.get(cc) ?? {
            buIds: [],
            buNames: [],
            provisionedUsers: 0,
            activeUsers: 0,
            allocatedBudgetUsd: 0,
            topUpsGrantedUsd: 0,
            effectiveBudgetUsd: 0,
            actualSpendUsd: 0,
            cacheSavingsUsd: 0,
            downgradeSavingsUsd: 0,
            hasUncapped: false,
          };
          prev.buIds.push(archived.buId);
          prev.buNames.push(`${archived.name} (Archived)`);
          prev.activeUsers += sp.activeUsers.size;
          prev.actualSpendUsd += sp.usd;
          prev.cacheSavingsUsd += sp.cacheSaved;
          prev.downgradeSavingsUsd += sp.dgSaved;
          ccGroups.set(cc, prev);
        }
      }
    }

    let totalAllocated = 0;
    let totalTopups = 0;
    let totalEffective = 0;
    let totalActual = 0;
    let strandedBudgetUsd = 0;
    let underUtilizedCount = 0;
    let constrainedCount = 0;

    const costCenterRows: CostCenterBvaRow[] = Array.from(ccGroups.entries())
      .map(([costCenter, g]) => {
        totalAllocated += g.allocatedBudgetUsd;
        totalTopups += g.topUpsGrantedUsd;
        totalEffective += g.effectiveBudgetUsd;
        totalActual += g.actualSpendUsd;

        const utilizationPct =
          !g.hasUncapped && g.effectiveBudgetUsd > 0
            ? computeUtilizationPct(g.actualSpendUsd, g.effectiveBudgetUsd)
            : null;
        const varianceUsd = Number((g.actualSpendUsd - g.effectiveBudgetUsd).toFixed(2));
        const variancePct =
          g.effectiveBudgetUsd > 0
            ? Number(((varianceUsd / g.effectiveBudgetUsd) * 100).toFixed(1))
            : null;

        let allocationHealth: AllocationHealth = 'balanced';
        if (utilizationPct !== null && utilizationPct >= 90) {
          allocationHealth = 'constrained';
          constrainedCount += 1;
        } else if (utilizationPct !== null && utilizationPct < 25 && g.effectiveBudgetUsd >= 50) {
          allocationHealth = 'under_utilized';
          underUtilizedCount += 1;
          strandedBudgetUsd += Math.max(0, g.effectiveBudgetUsd - g.actualSpendUsd);
        }

        const { savingsUsd: paygVsSeatsSavingsUsd } = compareWithSeats({
          seatPriceConfirmed: opsSettings.seatPriceConfirmed,
          seatPriceUsd: opsSettings.seatBenchmarkUsdPerUser,
          activePeople: g.activeUsers,
          monthFraction,
          spendUsd: g.actualSpendUsd,
        });

        return {
          costCenter,
          buIds: g.buIds,
          buNames: g.buNames,
          provisionedUsers: g.provisionedUsers,
          activeUsers: g.activeUsers,
          allocatedBudgetUsd: Number(g.allocatedBudgetUsd.toFixed(2)),
          topUpsGrantedUsd: Number(g.topUpsGrantedUsd.toFixed(2)),
          effectiveBudgetUsd: Number(g.effectiveBudgetUsd.toFixed(2)),
          actualSpendUsd: Number(g.actualSpendUsd.toFixed(4)),
          varianceUsd,
          variancePct,
          utilizationPct,
          allocationHealth,
          paygVsSeatsSavingsUsd,
          cacheSavingsUsd: Number(g.cacheSavingsUsd.toFixed(2)),
          downgradeSavingsUsd: Number(g.downgradeSavingsUsd.toFixed(2)),
        };
      })
      .sort((a, b) => b.actualSpendUsd - a.actualSpendUsd || b.effectiveBudgetUsd - a.effectiveBudgetUsd);

    // Spend that belongs to no cost center is still spend, so the total here matches the dashboard.
    totalActual += unallocatedDirectVertexUsd;

    const buLookup = new Map<string, { name: string; costCenter: string | null }>(
      Array.from(buById.entries()).map(([id, b]) => [id, { name: b.name, costCenter: b.costCenter }]),
    );
    for (const archived of deletedBuLabels) {
      if (!buLookup.has(archived.buId)) {
        buLookup.set(archived.buId, {
          name: `${archived.name} (Archived)`,
          costCenter: archived.costCenter,
        });
      }
    }
    const teamLookup = new Map(
      Array.from(teamById.entries()).map(([id, t]) => [id, { name: t.name }]),
    );
    const allFocusRows = buildFocus12RecordsFromBuckets({
      buckets: scopedActiveBuckets,
      rangeStartDate,
      rangeEndDate,
      billingPeriodStart,
      billingPeriodEnd,
      orgId: primaryOrg?.orgId ?? 'org-enterprise',
      orgName: primaryOrg?.name ?? 'Enterprise Organization',
      buById: buLookup,
      teamById: teamLookup,
      catalogById,
      pricingHistory,
      commitmentPools,
      timeZone,
    });

    let orgCapUsd: number | null = null;
    let orgRemainingUsd: number | null = null;
    if (scopeType === 'org') {
      const sumOfRemaining = totalEffective - totalActual;
      const hasUncappedVisibleBu = visibleBus.some((b) => Boolean(b.policy.monthlyUncapped));
      if (primaryOrg && !primaryOrg.policy.monthlyUncapped && primaryOrg.effectiveLimitUsd > 0) {
        orgCapUsd = Number(primaryOrg.effectiveLimitUsd.toFixed(2));
        const orgRemaining = primaryOrg.effectiveLimitUsd - totalActual;
        orgRemainingUsd = Number(
          (totalEffective > 0 && !hasUncappedVisibleBu
            ? Math.min(sumOfRemaining, orgRemaining)
            : orgRemaining
          ).toFixed(2),
        );
      } else if (totalEffective > 0 && !hasUncappedVisibleBu) {
        orgRemainingUsd = Number(sumOfRemaining.toFixed(2));
      }
    }

    const response: ChargebackResponsePayload = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      billingPeriodStart,
      billingPeriodEnd,
      range: query.range,
      month: query.month ?? null,
      scope: {
        scopeType,
        scopeId,
        scopeName,
      },
      summary: {
        totalAllocatedBudgetUsd: Number(totalAllocated.toFixed(2)),
        totalTopUpsGrantedUsd: Number(totalTopups.toFixed(2)),
        totalEffectiveBudgetUsd: Number(totalEffective.toFixed(2)),
        totalActualSpendUsd: Number(totalActual.toFixed(4)),
        netVarianceUsd: Number((totalActual - totalEffective).toFixed(2)),
        strandedBudgetUsd: Number(strandedBudgetUsd.toFixed(2)),
        underUtilizedCount,
        constrainedCount,
        unallocatedDirectVertexUsd: Number(unallocatedDirectVertexUsd.toFixed(4)),
        totalFocusRows: allFocusRows.length,
        orgCapUsd,
        orgRemainingUsd,
        ...(chargebackHasFallbackPricing ? { hasFallbackPricing: true } : {}),
      },
      costCenterRows,
      focusPreview: allFocusRows.slice(0, 20) as unknown as Focus12Record[],
      lockedDisplayCurrency,
      lockedExchangeRate,
      snapshotUsed: false,
      isClosedSnapshot: false,
      budgetsReflectCurrentConfig: Boolean(singleMonth?.isPastMonth),
      degraded: unified.degraded,
      dataUnavailable: unified.dataUnavailable,
      dataUnavailableReason: unified.dataUnavailableReason,
      sourceHealth: unified.sourceHealth,
      ...(chargebackHasFallbackPricing ? { hasFallbackPricing: true } : {}),
    };

    return response;
      },
      {
        shouldCache: (res) => !res.degraded && !res.dataUnavailable,
      },
    );
  });

  // -------------------------------------------------------------------------
  // 3. GET /api/v1/analytics/focus/export.csv — FinOps Foundation FOCUS 1.2 CSV
  // -------------------------------------------------------------------------
  app.get('/api/v1/analytics/focus/export.csv', async (req, reply) => {
    const query = parseOrReply(ChargebackQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const {
      sinceIso,
      untilIso,
      dayKeys,
      rangeStartDate,
      rangeEndDate,
      billingPeriodStart,
      billingPeriodEnd,
    } = resolveBillingWindow(query, now, timeZone, billingCycleStartDay);

    const [tree, catalog, allUsers, pricingHistory, commitmentPools, deletedBuLabels] =
      await Promise.all([
        buildHierarchyTree(services, { includeUsers: false, authUser }),
        services.repo.listModels(),
        services.repo.listUsers(),
        services.repo.listModelPricingHistory(),
        services.repo.listCommitmentPools({ status: 'active' }),
        services.repo.listDeletedBuLabels(),
      ]);
    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const buLookup = new Map<string, { name: string; costCenter: string | null }>(
      tree.organizations.flatMap((o) =>
        o.businessUnits.map((b) => [b.buId, { name: b.name, costCenter: b.costCenter }] as const),
      ),
    );
    for (const archived of deletedBuLabels) {
      if (!buLookup.has(archived.buId)) {
        buLookup.set(archived.buId, {
          name: `${archived.name} (Archived)`,
          costCenter: archived.costCenter,
        });
      }
    }
    const teamLookup = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, { name: t.name }] as const)),
      ),
    );

    const teamBuById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t.buId] as const)),
      ),
    );

    let scopeType: 'org' | 'bu' | 'team' = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    if (authUser?.role === 'team_manager') {
      scopeType = 'team';
      scopeId = authUser.teamId;
    } else if (authUser?.role === 'bu_admin') {
      if (scopeType === 'team' && teamBuById.get(scopeId) === authUser.buId) {
        scopeType = 'team';
      } else {
        scopeType = 'bu';
        scopeId = authUser.buId;
      }
    }

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: allUsers.filter((u) =>
        scopeType === 'team'
          ? u.teamId === scopeId
          : scopeType === 'bu'
            ? u.buId === scopeId
            : true,
      ),
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: dayKeys,
      fetchSinceIso: sinceIso,
      fetchUntilIso: untilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      filter: {
        orgId: scopeType === 'org' ? scopeId : undefined,
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
      },
      providerFilter: query.provider,
      allowOrgWideLitellm: false,
      now,
    });

    if (unified.dataUnavailable) {
      const currentBillingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
      const singleMonth = resolveSingleBillingMonthForWindow({
        range: query.range,
        month: query.month,
        rangeStartDate,
        rangeEndDate,
        currentBillingMonth,
        billingCycleStartDay,
      });
      const canUseSnapshot =
        Boolean(singleMonth) && query.source === 'all' && query.provider === 'all';
      const closure =
        canUseSnapshot && singleMonth
          ? await services.repo.getBillingPeriodClosure(singleMonth.billingMonth)
          : null;
      const selected =
        closure?.status === 'locked' && closure.snapshot
          ? selectClosedSnapshotRowsForScope(closure.snapshot, scopeType, scopeId)
          : null;
      if (closure?.status === 'locked' && closure.snapshot && selected?.eligible && singleMonth) {
        const snapshotRecords = buildFocus12RecordsFromSnapshot({
          rows: selected.rows,
          unattributedSpendUsd:
            scopeType === 'org' ? (closure.snapshot.unattributedSpendUsd ?? 0) : 0,
          billingMonth: singleMonth.billingMonth,
          billingPeriodStart,
          billingPeriodEnd,
          orgId: primaryOrg?.orgId ?? 'org-enterprise',
          orgName: primaryOrg?.name ?? 'Enterprise Organization',
          lockedCurrency: closure.frozenCurrency ?? closure.snapshot.displayCurrency ?? 'USD',
          lockedFxRate: closure.frozenFxRate ?? closure.snapshot.exchangeRateToUsd ?? 1,
        });
        const csv = buildEnterpriseFocus12Csv(snapshotRecords);
        const periodSlug = query.month || query.range;
        await recordAdminAudit(services, req, {
          action: 'logs.export',
          targetType: 'focus_csv',
          targetId: `${scopeType}:${scopeId}`,
          summary: `Exported closed-period snapshot FOCUS 1.2 CSV (${scopeType}:${scopeId}, ${snapshotRecords.length} rows)`,
          after: {
            scopeType,
            scopeId,
            rows: snapshotRecords.length,
            periodSlug,
            snapshotUsed: true,
          },
        });
        return reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header(
            'Content-Disposition',
            `attachment; filename="agy-focus-1.2-${scopeType}-${periodSlug}.csv"`,
          )
          .header('X-Agy-Snapshot-Used', 'true')
          .header('X-AGY-Truncated', 'false')
          .send(csv);
      }
      return reply.code(503).send({
        error: unified.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
        code: 'DATA_UNAVAILABLE',
      });
    }

    const nonProbeFocusBuckets = unified.activeBuckets.filter((b) => !isEphemeralProbeBucket(b));
    const scopedFocusBuckets =
      scopeType === 'team'
        ? nonProbeFocusBuckets.filter((b) => b.teamId === scopeId)
        : scopeType === 'bu'
          ? nonProbeFocusBuckets.filter((b) => b.buId === scopeId)
          : nonProbeFocusBuckets;

    const records = buildFocus12RecordsFromBuckets({
      buckets: scopedFocusBuckets,
      rangeStartDate,
      rangeEndDate,
      billingPeriodStart,
      billingPeriodEnd,
      orgId: primaryOrg?.orgId ?? 'org-enterprise',
      orgName: primaryOrg?.name ?? 'Enterprise Organization',
      buById: buLookup,
      teamById: teamLookup,
      catalogById,
      pricingHistory,
      commitmentPools,
      timeZone,
    });

    const csv = buildEnterpriseFocus12Csv(records);
    const periodSlug = query.month || query.range;
    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'focus_csv',
      targetId: `${scopeType}:${scopeId}`,
      summary: `Exported FOCUS 1.2 CSV (${scopeType}:${scopeId}, ${records.length} rows)`,
      after: { scopeType, scopeId, rows: records.length, periodSlug },
    });
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="agy-focus-1.2-${scopeType}-${periodSlug}.csv"`,
      )
      .header('X-AGY-Truncated', 'false')
      .send(csv);
  });

  // -------------------------------------------------------------------------
  // 4. GET /api/v1/analytics/digest/preview & POST /api/v1/analytics/digest/send
  // -------------------------------------------------------------------------
  async function buildDigestPayload(params: {
    authUser: ReturnType<typeof getAuthenticatedUser>;
    scopeType?: 'org' | 'bu' | 'team';
    scopeId?: string;
    range: UsageTimeRange;
    month?: string;
    from?: string;
    to?: string;
  }): Promise<DigestResponsePayload> {
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const billingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const { monthStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const { startDate: monthStartDate, nextStartDate: nextMonthStartDate } = getBillingMonthBounds(
      billingMonth,
      billingCycleStartDay,
    );
    const {
      todayKey: todayDate,
      sinceIso,
      untilIso,
      dayKeys,
      previousSinceIso,
      previousKeys,
      rangeStartDate,
      rangeEndDate,
    } = resolveUsageWindow(params, now, timeZone, billingCycleStartDay);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(params.authUser),
      scope: { scopeType: params.scopeType ?? null, scopeId: params.scopeId ?? null },
      period: {
        range: params.range,
        month: params.month ?? null,
        from: params.from ?? null,
        to: params.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayDate,
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        cacheTargetPct: opsSettings.cacheTargetPct ?? 70,
        runawayHourlyUsdThreshold: opsSettings.runawayHourlyUsdThreshold ?? 15,
        runawayHourlyReqThreshold: opsSettings.runawayHourlyReqThreshold ?? 30,
        displayCurrency: opsSettings.displayCurrency ?? 'USD',
        exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser ?? 30,
        seatPriceConfirmed: Boolean(opsSettings.seatPriceConfirmed),
        slackConfigured: Boolean(opsSettings.slackWebhookUrl?.trim()),
        teamsConfigured: Boolean(opsSettings.teamsWebhookUrl?.trim()),
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    return digestCache.getOrLoad(
      cacheKey,
      async (): Promise<DigestResponsePayload> => {
    const forecastSinceIso = getLocalMidnightIsoInTz(
      addDaysToDateKey(todayDate, -FORECAST_HISTORY_DAYS),
      timeZone,
    );
    const fetchSinceIso = [sinceIso, previousSinceIso, monthStartIso, forecastSinceIso].sort()[0];

    const [tree, catalog, allUsers, pendingTopups] = await Promise.all([
      buildHierarchyTree(services, { includeUsers: false, authUser: params.authUser }),
      services.repo.listModels(),
      services.repo.listUsers(),
      services.repo.listTopUpRequests({ status: 'pending' }),
    ]);
    const allActiveUsers = allUsers.filter((u) => u.status === 'active');

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );
    const userById = new Map(allActiveUsers.map((u) => [u.userId, u] as const));

    let scopeType: 'org' | 'bu' | 'team' = params.scopeType ?? 'org';
    let scopeId = params.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    if (params.authUser?.role === 'team_manager') {
      scopeType = 'team';
      scopeId = params.authUser.teamId;
    } else if (params.authUser?.role === 'bu_admin') {
      if (scopeType === 'team' && teamById.get(scopeId)?.buId === params.authUser.buId) {
        scopeType = 'team';
      } else {
        scopeType = 'bu';
        scopeId = params.authUser.buId;
      }
    }

    const scopeNode =
      scopeType === 'team'
        ? teamById.get(scopeId)
        : scopeType === 'bu'
          ? buById.get(scopeId)
          : primaryOrg;
    const scopeName = scopeNode?.name ?? scopeId;
    const effectiveBudgetUsd =
      scopeNode && !scopeNode.policy.monthlyUncapped ? scopeNode.effectiveLimitUsd : null;

    const scopedAllUsers = allUsers.filter((u) =>
      scopeType === 'team'
        ? u.teamId === scopeId
        : scopeType === 'bu'
          ? u.buId === scopeId
          : true,
    );
    const scopedUsers = scopedAllUsers.filter((u) => u.status === 'active');
    const scopedUserIds = new Set(scopedUsers.map((u) => u.userId));

    const scopedPendingTopupsCount = pendingTopups.filter((t) => {
      if (scopeType === 'org') return true;
      if (scopeType === 'bu') {
        if (t.scopeType === 'bu') return t.scopeId === scopeId;
        if (t.scopeType === 'team') return teamById.get(t.scopeId)?.buId === scopeId;
        return scopedUserIds.has(t.scopeId);
      }
      if (t.scopeType === 'team') return t.scopeId === scopeId;
      if (t.scopeType === 'user') return scopedUserIds.has(t.scopeId);
      return false;
    }).length;

    const filter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
    };

    let burstsFailed = false;
    const [unified, bursts] = await Promise.all([
      fetchUnifiedTelemetry({
        services,
        opsSettings,
        users: scopedAllUsers,
        catalog,
        primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        source: 'all',
        windowKeys: dayKeys,
        fetchSinceIso,
        fetchUntilIso: untilIso,
        includeHeatmap: false,
        includeHourly: false,
        hourlySinceIso: sinceIso,
        filter,
        providerFilter: 'all',
        allowOrgWideLitellm: false,
        now,
      }),
      useBigQuery
        ? services.bqTelemetry
            .getRunawayBurstOutliers(
              { ...filter, sinceIso, untilIso },
              {
                minHourlyUsd: opsSettings.runawayHourlyUsdThreshold ?? 15,
                minHourlyRequests: opsSettings.runawayHourlyReqThreshold ?? 30,
                limit: 10,
              },
            )
            .catch(() => {
              burstsFailed = true;
              return [];
            })
        : services.repo.getRunawayBurstOutliers(
            { ...filter, sinceIso, untilIso },
            {
              minHourlyUsd: opsSettings.runawayHourlyUsdThreshold ?? 15,
              minHourlyRequests: opsSettings.runawayHourlyReqThreshold ?? 30,
              limit: 10,
            },
          ),
    ]);

    const nonProbeDigestBuckets = unified.activeBuckets.filter((b) => !isEphemeralProbeBucket(b));
    const scopedDigestBuckets =
      scopeType === 'team'
        ? nonProbeDigestBuckets.filter((b) => b.teamId === scopeId)
        : scopeType === 'bu'
          ? nonProbeDigestBuckets.filter((b) => b.buId === scopeId)
          : nonProbeDigestBuckets;

    const prevKeySet = new Set(previousKeys);
    let mtdSpendUsd = 0;
    let windowSpendUsd = 0;
    let cacheSavingsUsd = 0;
    let downgradeSavingsUsd = 0;
    let totalInput = 0;
    let totalCached = 0;
    const activeUserIds = new Set<string>();
    const recentDays = new Map<string, number>();
    const curMoverMap = new Map<string, { label: string; usd: number }>();
    const prevMoverMap = new Map<string, number>();
    const modelCacheAgg = new Map<
      string,
      { uncachedInputTokens: number; cachedInputTokens: number }
    >();

    for (const b of scopedDigestBuckets) {
      const calc = computeUsageCost(b, catalogById);
      if (b.usageDate >= monthStartDate && b.usageDate <= todayDate) mtdSpendUsd += calc.totalUsd;
      recentDays.set(b.usageDate, (recentDays.get(b.usageDate) ?? 0) + calc.totalUsd);

      const moverKey =
        scopeType === 'org' ? b.buId : scopeType === 'bu' ? b.teamId : b.userId;
      if (prevKeySet.has(b.usageDate) && moverKey) {
        if (scopeType !== 'team' || scopedUserIds.has(moverKey)) {
          prevMoverMap.set(moverKey, (prevMoverMap.get(moverKey) ?? 0) + calc.totalUsd);
        }
      }
      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;

      windowSpendUsd += calc.totalUsd;
      cacheSavingsUsd += calc.cacheSavingsUsd;
      downgradeSavingsUsd += calc.downgradeSavingsUsd;
      totalInput += calc.totalInputTokens;
      totalCached += calc.cachedInputTokens;
      const mCache = modelCacheAgg.get(calc.resolvedModel) ?? {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
      };
      mCache.uncachedInputTokens += calc.uncachedInputTokens;
      mCache.cachedInputTokens += calc.cachedInputTokens;
      modelCacheAgg.set(calc.resolvedModel, mCache);
      if (b.userId && scopedUserIds.has(b.userId)) activeUserIds.add(b.userId);
      if (moverKey && (scopeType !== 'team' || scopedUserIds.has(moverKey))) {
        const label =
          scopeType === 'org'
            ? (buById.get(moverKey)?.name ?? moverKey)
            : scopeType === 'bu'
              ? (teamById.get(moverKey)?.name ?? moverKey)
              : (userById.get(moverKey)?.displayName ?? b.userEmail ?? moverKey);
        const cur = curMoverMap.get(moverKey);
        if (cur) cur.usd += calc.totalUsd;
        else curMoverMap.set(moverKey, { label, usd: calc.totalUsd });
      }
    }

    // A finished month has no forecast: its spend is final.
    const finishedMonth = Boolean(params.month) && params.month !== billingMonth;
    const monthSpendUsd = finishedMonth ? windowSpendUsd : mtdSpendUsd;
    const utilizationPct =
      effectiveBudgetUsd && effectiveBudgetUsd > 0
        ? computeUtilizationPct(monthSpendUsd, effectiveBudgetUsd)
        : null;
    const { projectedEomUsd, projectedEomPct } = finishedMonth
      ? { projectedEomUsd: Number(monthSpendUsd.toFixed(2)), projectedEomPct: utilizationPct }
      : forecastMonthEnd({
          dailySpend: Array.from(recentDays, ([date, spendUsd]) => ({ date, spendUsd })),
          todayKey: todayDate,
          monthStartDate,
          nextMonthStartDate,
          monthToDateUsd: mtdSpendUsd,
          monthlyCapUsd: effectiveBudgetUsd,
        });

    const todaySpend = recentDays.get(todayDate) ?? 0;
    let prevSum = 0;
    let prevCount = 0;
    for (let i = 1; i <= 7; i += 1) {
      const v = recentDays.get(addDaysToDateKey(todayDate, -i)) ?? 0;
      if (v > 0) {
        prevSum += v;
        prevCount += 1;
      }
    }
    const rolling7dAvg = prevCount > 0 ? prevSum / prevCount : 0;
    const anomalyRatio = rolling7dAvg > 0 ? Number((todaySpend / rolling7dAvg).toFixed(2)) : 0;
    const anomalyDetected = prevCount >= 3 && todaySpend >= 1 && anomalyRatio >= 2;

    const { savingsUsd: paygVsSeatsSavingsUsd } = compareWithSeats({
      seatPriceConfirmed: opsSettings.seatPriceConfirmed,
      seatPriceUsd: opsSettings.seatBenchmarkUsdPerUser,
      activePeople: activeUserIds.size,
      monthFraction: getMonthFraction({
        range: params.range,
        month: params.month,
        dayCount: dayKeys.length,
        billingMonth,
        billingCycleStartDay,
      }),
      spendUsd: windowSpendUsd,
    });

    const topMovers = computeSpendDrivers(curMoverMap, prevMoverMap, 3).map((d) => ({
      label: d.label,
      spendUsd: Number(d.currentUsd.toFixed(2)),
      deltaUsd: Number(d.deltaUsd.toFixed(2)),
    }));

    const cachePct = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
    const cacheTarget = opsSettings.cacheTargetPct ?? 70;
    let missedCacheWindowUsd = 0;
    for (const [modelId, mCache] of modelCacheAgg.entries()) {
      const pricingEntry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
      missedCacheWindowUsd += computeMissedCacheOpportunityUsd({
        modelId,
        uncachedInputTokens: mCache.uncachedInputTokens,
        cachedInputTokens: mCache.cachedInputTokens,
        cacheTargetPct: cacheTarget,
        pricingEntry,
      });
    }
    const periodDays = Math.max(1, dayKeys.length);
    const monthlyMultiplier =
      params.month || params.range === 'last_month' || params.range === '30d'
        ? 1
        : 30 / periodDays;
    const missedCacheEst = Number((missedCacheWindowUsd * monthlyMultiplier).toFixed(2));
    const displayCurrency = opsSettings.displayCurrency ?? 'USD';
    const exchangeRateToUsd = opsSettings.exchangeRateToUsd ?? 1;

    const topRecommendation =
      bursts.length > 0
        ? {
            title: `Investigate ${bursts.length} runaway agent burst${bursts.length === 1 ? '' : 's'} (peak ${formatDigestMoney(bursts[0].spendUsd, displayCurrency, exchangeRateToUsd, 2)}/hr)`,
            estimatedMonthlySavingsUsd: null,
          }
        : missedCacheEst >= 5
          ? {
              title: `Improve prompt cache hit rate (${cachePct.toFixed(0)}% → ${cacheTarget}%)`,
              estimatedMonthlySavingsUsd: missedCacheEst,
            }
          : null;

    return {
      generatedAt: now.toISOString(),
      periodLabel: params.month ? `Billing ${params.month}` : `Last ${dayKeys.length}d (${rangeStartDate} – ${rangeEndDate})`,
      scopeName,
      mtdSpendUsd: Number(monthSpendUsd.toFixed(2)),
      effectiveBudgetUsd,
      utilizationPct,
      projectedEomUsd,
      projectedEomPct,
      cacheSavingsUsd: Number(cacheSavingsUsd.toFixed(2)),
      downgradeSavingsUsd: Number(downgradeSavingsUsd.toFixed(2)),
      paygVsSeatsSavingsUsd,
      activeUsersCount: activeUserIds.size,
      provisionedUsersCount: scopedUsers.length,
      pendingTopupsCount: scopedPendingTopupsCount,
      anomalyDetected,
      anomalyRatio,
      runawayBurstsCount: bursts.length,
      topMovers,
      topRecommendation,
      slackConfigured: Boolean(opsSettings.slackWebhookUrl?.trim()),
      teamsConfigured: Boolean(opsSettings.teamsWebhookUrl?.trim()),
      degraded: unified.degraded || burstsFailed,
      dataUnavailable: unified.dataUnavailable,
      dataUnavailableReason: unified.dataUnavailableReason,
      sourceHealth: unified.sourceHealth,
    };
      },
      {
        shouldCache: (res) => !res.degraded && !res.dataUnavailable,
      },
    );
  }

  app.get('/api/v1/analytics/digest/preview', async (req, reply) => {
    const query = parseOrReply(ChargebackQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    return buildDigestPayload({
      authUser: getAuthenticatedUser(req),
      scopeType: query.scopeType,
      scopeId: query.scopeId,
      range: query.range,
      month: query.month,
      from: query.from,
      to: query.to,
    });
  });

  app.post('/api/v1/analytics/digest/send', async (req, reply) => {
    const input = parseOrReply(SendFinOpsDigestInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    const digest = await buildDigestPayload({
      authUser: getAuthenticatedUser(req),
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      range: input.range,
      month: input.month,
    });

    const targets: Array<{ channel: 'slack' | 'teams'; url: string }> = [];
    const decryptedSlack = decryptWebhookUrl(
      opsSettings.slackWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    if ((input.target === 'slack' || input.target === 'all') && decryptedSlack) {
      targets.push({ channel: 'slack', url: decryptedSlack });
    }
    const decryptedTeams = decryptWebhookUrl(
      opsSettings.teamsWebhookUrl,
      services.config,
      services.sessionSecret,
    );
    if ((input.target === 'teams' || input.target === 'all') && decryptedTeams) {
      targets.push({ channel: 'teams', url: decryptedTeams });
    }

    if (targets.length === 0) {
      return reply.code(400).send({
        error: 'No Slack or Microsoft Teams webhook URL is configured in Guardrails & Settings.',
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }

    for (const t of targets) {
      if (!isSafeHttpsIssuerUrl(t.url)) {
        return reply.code(400).send({
          error: `Configured ${t.channel} webhook URL is not a safe public HTTPS endpoint`,
          code: 'UNSAFE_WEBHOOK_URL',
        });
      }
      const dnsSafe = await assertSafeModelApiBaseWithDns(t.url, {
        allowPrivateVpc: false,
        allowedPrivateHosts: [],
        skipDnsLookup: services.config.nodeEnv === 'test',
      });
      if (!dnsSafe.ok) {
        return reply.code(400).send({
          error: `Configured ${t.channel} webhook URL failed SSRF DNS validation: ${dnsSafe.error}`,
          code: 'UNSAFE_WEBHOOK_URL',
        });
      }
    }

    if (digest.dataUnavailable) {
      return reply.code(503).send({
        error: digest.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
        code: 'DATA_UNAVAILABLE',
      });
    }

    const digestClosure = input.month
      ? await services.repo.getBillingPeriodClosure(input.month)
      : null;
    const digestCurrency =
      digestClosure?.status === 'locked'
        ? digestClosure.frozenCurrency
        : opsSettings.displayCurrency;
    const digestFxRate =
      digestClosure?.status === 'locked'
        ? digestClosure.frozenFxRate
        : opsSettings.exchangeRateToUsd;
    const fmtMoney = (usd: number, decimals = 2) =>
      formatDigestMoney(usd, digestCurrency, digestFxRate, decimals);

    const summaryLines = [
      `*${BRAND_NAME} Digest — ${digest.scopeName}* (${digest.periodLabel})`,
      `• MTD Spend: *${fmtMoney(digest.mtdSpendUsd, 2)}*${digest.effectiveBudgetUsd ? ` / ${fmtMoney(digest.effectiveBudgetUsd, 0)} (${digest.utilizationPct?.toFixed(0)}%)` : ''} · Month-end forecast: *${fmtMoney(digest.projectedEomUsd, 0)}*`,
      `• Savings: Cache *${fmtMoney(digest.cacheSavingsUsd, 2)}* + Auto-Downgrade *${fmtMoney(digest.downgradeSavingsUsd, 2)}*${digest.paygVsSeatsSavingsUsd !== null ? ` · PAYG vs Seats: *${digest.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}${fmtMoney(Math.abs(digest.paygVsSeatsSavingsUsd), 0)}*` : ''}`,
      `• Adoption: *${digest.activeUsersCount}/${digest.provisionedUsersCount}* active devs · Pending top-ups: *${digest.pendingTopupsCount}* · Runaway bursts: *${digest.runawayBurstsCount}*`,
    ];
    if (digest.topMovers.length > 0) {
      summaryLines.push(
        `• Top spend drivers: ${digest.topMovers.map((m) => `${m.label} (${fmtMoney(m.spendUsd, 2)})`).join(', ')}`,
      );
    }
    if (digest.topRecommendation) {
      const estSavingsSuffix =
        digest.topRecommendation.estimatedMonthlySavingsUsd !== null
          ? ` (est. ${fmtMoney(digest.topRecommendation.estimatedMonthlySavingsUsd, 0)}/mo savings)`
          : '';
      summaryLines.push(
        `• Recommended action: ${digest.topRecommendation.title}${estSavingsSuffix}`,
      );
    }

    const deliveries: SendDigestResponse['deliveries'] = [];
    for (const t of targets) {
      const payload =
        t.channel === 'slack'
          ? { text: summaryLines.join('\n') }
          : {
              '@type': 'MessageCard',
              '@context': 'http://schema.org/extensions',
              summary: `${BRAND_NAME} Digest — ${digest.scopeName}`,
              themeColor: digest.anomalyDetected || digest.runawayBurstsCount > 0 ? 'D97706' : '2E6FFF',
              title: `${BRAND_NAME} Digest — ${digest.scopeName} (${digest.periodLabel})`,
              text: summaryLines.slice(1).join('\n\n'),
            };
      try {
        const res = await fetch(t.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8_000),
        });
        deliveries.push({
          channel: t.channel,
          ok: res.ok,
          statusCode: res.status,
          message: res.ok
            ? `Delivered to ${t.channel} (HTTP ${res.status})`
            : `Webhook returned HTTP ${res.status}`,
        });
      } catch (err) {
        deliveries.push({
          channel: t.channel,
          ok: false,
          message: err instanceof Error ? err.message : 'Network error',
        });
      }
    }

    const allOk = deliveries.every((d) => d.ok);
    await recordAdminAudit(services, req, {
      action: 'finops.digest_sent',
      targetType: 'finops_digest',
      targetId: digest.scopeName,
      summary: `Sent Executive FinOps Digest (${digest.periodLabel}) to ${deliveries.map((d) => `${d.channel}:${d.ok ? 'ok' : 'fail'}`).join(', ')}`,
      after: { scopeName: digest.scopeName, periodLabel: digest.periodLabel, deliveries },
    });

    const response: SendDigestResponse = {
      ok: allOk,
      sentAt: new Date().toISOString(),
      deliveries,
      digest,
    };
    return response;
  });
}
