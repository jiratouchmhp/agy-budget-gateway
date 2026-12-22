import { describe, expect, it } from 'vitest';
import {
  FOCUS_12_HEADERS,
  buildDeveloperCoachingSummary,
  buildFocus12Csv,
  computeMissedCacheOpportunityUsd,
  computeSpendConcentration,
  computeSpendDrivers,
  escapeFinOpsCsvCell,
  extractEffortTier,
  generateFinOpsRecommendations,
  simulateWhatIfScenario,
  type Focus12Record,
  type WhatIfBaseline,
} from '@agy/shared';

describe('FinOps for AI Coding Tools Engine (@agy/shared)', () => {
  it('extracts reasoning effort tiers from requested_model strings', () => {
    expect(extractEffortTier('gemini-4-neon-xhigh')).toBe('xhigh');
    expect(extractEffortTier('gemini-4-argon-high')).toBe('high');
    expect(extractEffortTier('claude-opus-5-5-thinking')).toBe('high');
    expect(extractEffortTier('gemini-4-hydrogen-medium')).toBe('medium');
    expect(extractEffortTier('gemini-4-hydrogen-low')).toBe('low');
    expect(extractEffortTier('gemini-4-hydrogen')).toBe('default');
    expect(extractEffortTier('')).toBe('default');
  });

  it('quantifies missed prompt cache opportunity accurately and returns 0 when at target', () => {
    // 1M uncached + 0 cached on gemini-4-neon ($3.00 in, $0.15 cached => $2.85/1M spread) at 70% target
    const opp = computeMissedCacheOpportunityUsd({
      modelId: 'gemini-4-neon',
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 0,
      cacheTargetPct: 70,
    });
    expect(opp).toBeCloseTo(1.995, 3);

    // Already at 80% cache hit >= 70% target => 0 missed opportunity
    const zeroOpp = computeMissedCacheOpportunityUsd({
      modelId: 'gemini-4-neon',
      uncachedInputTokens: 200_000,
      cachedInputTokens: 800_000,
      cacheTargetPct: 70,
    });
    expect(zeroOpp).toBe(0);
  });

  it('computes Pareto spend concentration, Gini, and scales cleanly to 1,500 active users', () => {
    const empty = computeSpendConcentration([]);
    expect(empty.activeUsersCount).toBe(0);
    expect(empty.top10PctSpendShare).toBe(0);

    // 1,500 users: 150 power users ($200) + 1,350 normal users ($10)
    const spends = [
      ...Array.from({ length: 150 }, () => 200),
      ...Array.from({ length: 1350 }, () => 10),
    ];
    const conc = computeSpendConcentration(spends);
    expect(conc.activeUsersCount).toBe(1500);
    expect(conc.top10PctUserCount).toBe(150);
    // Top 10% = 30,000 / 43,500 = 69.0%
    expect(conc.top10PctSpendShare).toBeCloseTo(69.0, 1);
    expect(conc.medianUserSpendUsd).toBe(10);
    expect(conc.outlierThresholdUsd).toBe(30); // max(25, 3 * 10)
    expect(conc.outlierUsersCount).toBe(150);
    expect(conc.giniCoefficient).toBeGreaterThan(0.5);
    expect(conc.paretoCurve.length).toBe(11);
    expect(conc.paretoCurve[0]).toEqual({ userPct: 0, spendPct: 0 });
    expect(conc.paretoCurve[conc.paretoCurve.length - 1]).toEqual({ userPct: 100, spendPct: 100 });
  });

  it('computes period-over-period spend variance drivers sorted by largest delta', () => {
    const cur = new Map([
      ['bu-a', { label: 'Platform', usd: 400 }],
      ['bu-b', { label: 'Digital', usd: 150 }],
      ['bu-c', { label: 'Payments', usd: 90 }],
    ]);
    const prev = new Map([
      ['bu-a', 150],
      ['bu-b', 180],
      ['bu-c', 50],
    ]);
    const drivers = computeSpendDrivers(cur, prev, 3);
    expect(drivers[0].id).toBe('bu-a');
    expect(drivers[0].deltaUsd).toBe(250);
    expect(drivers[1].id).toBe('bu-c');
    expect(drivers[2].id).toBe('bu-b');
    expect(drivers[2].deltaUsd).toBe(-30);
  });

  it('simulates interactive What-If savings across all 4 levers without double-counting', () => {
    const baseline: WhatIfBaseline = {
      periodDays: 30,
      monthlyMultiplier: 1,
      currentMonthlyRunRateUsd: 1000,
      currentCacheHitRatePct: 20,
      currentThinkingCostUsd: 300,
      currentFrontierUsd: 800,
      activeUsersCount: 5,
      activeUserMonthlySpendsUsd: [300, 220, 180, 160, 140],
      models: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          tier: 'frontier',
          requestCount: 1000,
          uncachedInputTokens: 40_000_000,
          cachedInputTokens: 10_000_000,
          outputTokens: 16_900_000,
          thinkingTokens: 15_000_000,
          inputCostUsd: 160,
          cachedInputCostUsd: 2,
          outputCostUsd: 338,
          thinkingCostUsd: 300,
          totalUsd: 800,
          inputUsdPer1m: 4.0,
          cachedInputUsdPer1m: 0.2,
          outputUsdPer1m: 20.0,
          thinkingOutputUsdPer1m: 20.0,
        },
        {
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          tier: 'flash',
          requestCount: 4000,
          uncachedInputTokens: 40_000_000,
          cachedInputTokens: 10_000_000,
          outputTokens: 18_500_000,
          thinkingTokens: 0,
          inputCostUsd: 60,
          cachedInputCostUsd: 0.75,
          outputCostUsd: 139.25,
          thinkingCostUsd: 0,
          totalUsd: 200,
          inputUsdPer1m: 1.5,
          cachedInputUsdPer1m: 0.075,
          outputUsdPer1m: 7.5,
          thinkingOutputUsdPer1m: 7.5,
        },
      ],
      targetEconomyModels: [
        {
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          inputUsdPer1m: 1.5,
          cachedInputUsdPer1m: 0.075,
          outputUsdPer1m: 7.5,
          thinkingOutputUsdPer1m: 7.5,
        },
      ],
    };

    const sim = simulateWhatIfScenario(baseline, {
      frontierShiftPct: 50,
      targetEconomyModelId: 'gemini-4-hydrogen',
      targetCacheHitPct: 70,
      thinkingReductionPct: 30,
      simulatedUserMonthlyCapUsd: 120,
    });

    expect(sim.baselineMonthlyUsd).toBe(1000);
    expect(sim.savingsByLever.modelRoutingUsd).toBeGreaterThan(200);
    expect(sim.savingsByLever.promptCacheUsd).toBeGreaterThan(50);
    expect(sim.savingsByLever.thinkingDisciplineUsd).toBeGreaterThan(50);
    expect(sim.monthlySavingsUsd).toBeLessThanOrEqual(1000);
    expect(sim.simulatedMonthlyUsd).toBeCloseTo(1000 - sim.monthlySavingsUsd, 1);
    expect(sim.annualizedSavingsUsd).toBeCloseTo(sim.monthlySavingsUsd * 12, 1);
    expect(sim.capImpact.activeUsersCount).toBe(5);
  });

  it('generates deterministic optimization recommendations and zero recommendations on empty telemetry', () => {
    const emptyRecs = generateFinOpsRecommendations({
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Acme',
      monthlyMultiplier: 1,
      cacheTargetPct: 70,
      totalUsd: 0,
      totalRequests: 0,
      cacheHitRatePct: 0,
      missedCacheOpportunityUsd: 0,
      thinkingTaxUsd: 0,
      thinkingCostSharePct: 0,
      longContextCliffRequests: 0,
      longContextCliffUsd: 0,
      modelEfficiency: [],
      runawayBursts: [],
      underUtilizedScopes: [],
      chronicTopUpScopes: [],
      idlePhase1KeysCount: 0,
    });
    expect(emptyRecs).toHaveLength(0);

    const recs = generateFinOpsRecommendations({
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Acme',
      monthlyMultiplier: 2,
      cacheTargetPct: 70,
      totalUsd: 500,
      totalRequests: 200,
      cacheHitRatePct: 22,
      missedCacheOpportunityUsd: 60,
      thinkingTaxUsd: 120,
      thinkingCostSharePct: 58,
      longContextCliffRequests: 12,
      longContextCliffUsd: 40,
      modelEfficiency: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          provider: 'google',
          tier: 'frontier',
          requestCount: 40,
          requestSharePct: 20,
          totalUsd: 350,
          spendSharePct: 70,
          spendToVolumeRatio: 3.5,
          totalTokens: 10_000_000,
          effectiveUsdPer1mTokens: 35,
          cacheHitRatePct: 15,
          missedCacheSavingsUsd: 40,
          thinkingTokens: 5_000_000,
          thinkingCostUsd: 100,
          thinkingCostSharePct: 58,
          thinkingToOutputRatio: 1.4,
          avgInputTokens: 60_000,
          longContextRequests: 0,
          longContextCostUsd: 0,
        },
      ],
      runawayBursts: [],
      underUtilizedScopes: [
        { scopeType: 'bu', scopeId: 'bu-x', scopeName: 'Labs', allocatedUsd: 1000, utilizationPct: 8 },
      ],
      chronicTopUpScopes: [
        { scopeType: 'team', scopeId: 'team-y', scopeName: 'Core', approvedCount: 3, avgRequestedUsd: 75 },
      ],
      idlePhase1KeysCount: 4,
    });

    expect(recs.length).toBeGreaterThanOrEqual(5);
    expect(recs.some((r) => r.category === 'model_routing')).toBe(true);
    expect(recs.some((r) => r.category === 'prompt_cache')).toBe(true);
    expect(recs.some((r) => r.category === 'thinking_tax')).toBe(true);
    expect(recs.some((r) => r.category === 'long_context')).toBe(true);
    expect(recs.some((r) => r.category === 'chronic_topups')).toBe(true);
    expect(recs.some((r) => r.category === 'idle_keys')).toBe(true);

    // Non-USD displayCurrency formats all recommendation strings in local currency with zero $ leaks
    const thbRecs = generateFinOpsRecommendations({
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Acme',
      monthlyMultiplier: 2,
      cacheTargetPct: 70,
      totalUsd: 500,
      totalRequests: 200,
      cacheHitRatePct: 22,
      missedCacheOpportunityUsd: 60,
      thinkingTaxUsd: 120,
      thinkingCostSharePct: 58,
      longContextCliffRequests: 12,
      longContextCliffUsd: 40,
      modelEfficiency: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          provider: 'google',
          tier: 'frontier',
          requestCount: 40,
          requestSharePct: 20,
          totalUsd: 350,
          spendSharePct: 70,
          spendToVolumeRatio: 3.5,
          totalTokens: 10_000_000,
          effectiveUsdPer1mTokens: 35,
          cacheHitRatePct: 15,
          missedCacheSavingsUsd: 40,
          thinkingTokens: 5_000_000,
          thinkingCostUsd: 100,
          thinkingCostSharePct: 58,
          thinkingToOutputRatio: 1.4,
          avgInputTokens: 60_000,
          longContextRequests: 0,
          longContextCostUsd: 0,
        },
      ],
      runawayBursts: [],
      underUtilizedScopes: [
        { scopeType: 'bu', scopeId: 'bu-x', scopeName: 'Labs', allocatedUsd: 1000, utilizationPct: 8 },
      ],
      chronicTopUpScopes: [
        { scopeType: 'team', scopeId: 'team-y', scopeName: 'Core', approvedCount: 3, avgRequestedUsd: 75 },
      ],
      idlePhase1KeysCount: 4,
      displayCurrency: 'THB',
      exchangeRateToUsd: 35.5,
    });
    expect(thbRecs.length).toBeGreaterThanOrEqual(5);
    for (const r of thbRecs) {
      expect(r.title).not.toContain('$');
      expect(r.detail).not.toContain('$');
    }
    expect(thbRecs.some((r) => r.title.includes('฿') || r.detail.includes('฿'))).toBe(true);
  });

  it('serializes FinOps Foundation FOCUS 1.2 CSV with formula-injection protection', () => {
    expect(escapeFinOpsCsvCell('=CMD|calc')).toBe("'=CMD|calc");
    expect(escapeFinOpsCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeFinOpsCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");

    const row: Focus12Record = {
      BillingPeriodStart: '2026-12-01T00:00:00Z',
      BillingPeriodEnd: '2027-01-01T00:00:00Z',
      ChargePeriodStart: '2026-12-15T00:00:00Z',
      ChargePeriodEnd: '2026-12-16T00:00:00Z',
      ChargeCategory: 'Usage',
      ChargeFrequency: 'Usage-Based',
      BillingAccountId: 'org-1',
      BillingAccountName: '=Acme Corp',
      SubAccountId: 'bu-eng',
      SubAccountName: 'Engineering',
      ProviderName: 'Google Cloud',
      PublisherName: 'Google',
      ServiceCategory: 'AI and Machine Learning',
      ServiceName: 'Vertex AI / Antigravity PAYG',
      SkuId: 'gemini-4-neon',
      SkuPriceId: 'gemini-4-neon:input_cached',
      PricingCategory: 'Standard',
      PricingUnit: '1M Tokens',
      PricingQuantity: 1.5,
      ListUnitPrice: 3.0,
      ListCost: 4.5,
      EffectiveCost: 0.225,
      BilledCost: 0.225,
      BillingCurrency: 'USD',
      Tags: JSON.stringify({ cost_center: 'CC-100', user_email: 'dev@corp.com' }),
    };

    const csv = buildFocus12Csv([row]);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe(FOCUS_12_HEADERS.join(','));
    expect(lines[1]).toContain("'=Acme Corp");
    expect(lines[1]).toContain('gemini-4-neon:input_cached');
    expect(lines[1]).toContain('0.225');
  });

  it('builds deterministic personal developer coaching tips and EOM crossing dates', () => {
    const summary = buildDeveloperCoachingSummary({
      mtdSpendUsd: 60,
      effectiveLimitUsd: 100,
      downgradePct: 90,
      hardStopPct: 100,
      daysElapsed: 10,
      daysInMonth: 31,
      todayKey: '2026-12-10',
      personalCacheHitRatePct: 20,
      teamAvgCacheHitPct: 68,
      thinkingCostSharePct: 55,
      longContextRequests: 3,
      totalRequests: 25,
      dailyBurn14d: [{ date: '2026-12-10', spendUsd: 6, requests: 4 }],
      topModels: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          provider: 'google',
          spendUsd: 45,
          spendSharePct: 75,
          requestSharePct: 20,
          requests: 5,
        },
      ],
    });

    expect(summary.projectedEomUsd).toBe(186);
    expect(summary.projectedCrossingKind).toBe('hard_stop');
    expect(summary.projectedCrossingDate).toBe('2026-12-17');
    expect(summary.tips.map((t) => t.id)).toEqual(
      expect.arrayContaining([
        'tip-cache-below-team',
        'tip-thinking-high',
        'tip-long-context',
        'tip-frontier-heavy',
      ]),
    );
  });
});
