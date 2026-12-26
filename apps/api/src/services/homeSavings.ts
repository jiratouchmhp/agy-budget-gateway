import {
  computeCombinedMonthlySavings,
  computeMissedCacheOpportunityUsd,
  getDefaultModelPricing,
  type FinOpsRecommendation,
  type HomeSavingsOpportunity,
  type ModelCatalogEntry,
  type ModelEfficiencyRow,
  type WhatIfBaseline,
  type WhatIfModelBaseline,
} from '@agy/shared';
import { inferProvider } from '../routes/analytics.js';

/** What one model was used for in the month. */
export interface ModelUse {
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

/** Each model's share, cache use and long prompts, highest spend first, and the same as input for the planner. */
export function describeModelUse(params: {
  modelAgg: ReadonlyMap<string, ModelUse>;
  /** Requests past the prompt length from which a model charges more. */
  cliffByModel: ReadonlyMap<string, { reqs: number; usd: number }>;
  catalogById: Map<string, ModelCatalogEntry>;
  cacheTargetPct: number;
  totalRequests: number;
  totalUsd: number;
}): { modelEfficiency: ModelEfficiencyRow[]; whatIfModels: WhatIfModelBaseline[]; missedCacheUsd: number } {
  const { modelAgg, cliffByModel, catalogById, cacheTargetPct, totalRequests, totalUsd } = params;
  let totalMissedCacheUsd = 0;
  const modelEfficiency: ModelEfficiencyRow[] = [];
  const whatIfModels: WhatIfModelBaseline[] = [];
  for (const [modelId, m] of modelAgg.entries()) {
    const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
    const provider = inferProvider(modelId, catalogById);
    const totalModelInput = m.uncachedInputTokens + m.cachedInputTokens;
    const totalModelTokens = totalModelInput + m.outputTokens + m.thinkingTokens;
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
    const outPlusThink = m.outputCostUsd + m.thinkingCostUsd;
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
      spendToVolumeRatio:
        requestSharePct > 0 ? Number((spendSharePct / requestSharePct).toFixed(2)) : 0,
      totalTokens: Math.round(totalModelTokens),
      effectiveUsdPer1mTokens:
        totalModelTokens > 0 ? Number(((m.totalUsd / totalModelTokens) * 1_000_000).toFixed(2)) : 0,
      cacheHitRatePct:
        totalModelInput > 0 ? Number(((m.cachedInputTokens / totalModelInput) * 100).toFixed(1)) : 0,
      missedCacheSavingsUsd: Number(missedCache.toFixed(4)),
      thinkingTokens: Math.round(m.thinkingTokens),
      thinkingCostUsd: Number(m.thinkingCostUsd.toFixed(4)),
      thinkingCostSharePct:
        outPlusThink > 0 ? Number(((m.thinkingCostUsd / outPlusThink) * 100).toFixed(1)) : 0,
      thinkingToOutputRatio:
        m.outputTokens > 0 ? Number((m.thinkingTokens / m.outputTokens).toFixed(2)) : 0,
      avgInputTokens: m.requestCount > 0 ? Math.round(totalModelInput / m.requestCount) : 0,
      longContextRequests: cliff?.reqs ?? 0,
      longContextCostUsd: Number((cliff?.usd ?? 0).toFixed(4)),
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
  return { modelEfficiency, whatIfModels, missedCacheUsd: totalMissedCacheUsd };
}

/** The two best changes that do not count the same dollars twice. */
export function buildTopNonOverlappingSavings(params: {
  recommendations: readonly FinOpsRecommendation[];
  modelEfficiency: readonly ModelEfficiencyRow[];
  whatIfBaseline: WhatIfBaseline;
  cacheTargetPct: number;
}): { totalMonthlyUsd: number; items: HomeSavingsOpportunity[] } {
  const candidates = params.recommendations.filter(
    (r): r is FinOpsRecommendation & { estimatedMonthlySavingsUsd: number } =>
      typeof r.estimatedMonthlySavingsUsd === 'number' && r.estimatedMonthlySavingsUsd >= 1,
  );
  if (candidates.length === 0) {
    return { totalMonthlyUsd: 0, items: [] };
  }

  const labelFor = (rec: FinOpsRecommendation): string => {
    switch (rec.category) {
      case 'prompt_cache':
        return 'Improve prompt cache reuse';
      case 'long_context':
        return 'Shorten long prompts';
      case 'thinking_tax':
        return 'Use lighter reasoning for routine edits';
      case 'model_routing': {
        const heavy = params.modelEfficiency.find(
          (m) => m.tier === 'frontier' || m.tier === 'pro',
        );
        return heavy
          ? `Route routine requests from ${heavy.displayName}`
          : 'Route routine requests to faster models';
      }
      default:
        return rec.title;
    }
  };

  const combined = computeCombinedMonthlySavings(
    { whatIfBaseline: params.whatIfBaseline, cacheTargetPct: params.cacheTargetPct },
    candidates,
  );
  const labelForCategory = (category: FinOpsRecommendation['category']): string => {
    const rec = candidates.find((c) => c.category === category);
    return rec ? labelFor(rec) : category;
  };
  const idForCategory = (category: FinOpsRecommendation['category']): string =>
    candidates.find((c) => c.category === category)?.id ?? category;

  const items: HomeSavingsOpportunity[] = combined.parts
    .map((part) => ({
      id: idForCategory(part.category),
      label: labelForCategory(part.category),
      monthlyUsd: Number(part.usd.toFixed(2)),
    }))
    .filter((it) => it.monthlyUsd >= 1)
    .sort((a, b) => b.monthlyUsd - a.monthlyUsd)
    .slice(0, 2);

  if (items.length === 0) {
    return { totalMonthlyUsd: 0, items: [] };
  }
  return {
    totalMonthlyUsd: combined.combinedMonthlyUsd,
    items,
  };
}
