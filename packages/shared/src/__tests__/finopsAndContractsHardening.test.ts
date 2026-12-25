import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdminApiTokenSchema,
  CreateAdminApiTokenInputSchema,
  CreateServiceAccountInputSchema,
  DEFAULT_1P_MODEL_CATALOG,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_MODEL_PRICING_MAP,
  DEFAULT_OPS_SETTINGS,
  DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD,
  DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD,
  FinOpsEventSchema,
  OpsSettingsSchema,
  OverviewStatsSchema,
  ServiceAccountSchema,
  UpdateOpsSettingsInputSchema,
  UpdateServiceAccountInputSchema,
  WifAudienceSchema,
  buildDeveloperCoachingSummary,
  computeCombinedMonthlySavings,
  computeCostBreakdown,
  computeUsageCost,
  computeUtilizationPct,
  generateFinOpsRecommendations,
  pickCheapestEconomyModel,
  resolveModelAlias,
  simulateWhatIfScenario,
  type AdminApiToken,
  type ChargebackReportResponse,
  type CreateAdminApiTokenInput,
  type CreateServiceAccountInput,
  type FinOpsEfficiencyResponse,
  type FinOpsRecommendation,
  type ModelCatalogEntry,
  type ServiceAccount,
  type ToolUsageAnalyticsResponse,
  type UpdateOpsSettingsInput,
  type UpdateServiceAccountInput,
  type WhatIfBaseline,
} from '../index.js';

function makeModel(overrides: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'modelId'>): ModelCatalogEntry {
  return {
    displayName: overrides.modelId,
    provider: 'google',
    tier: 'flash',
    enabled: true,
    lifecycleStatus: 'active',
    inputUsdPer1m: 1.0,
    outputUsdPer1m: 5.0,
    cachedInputUsdPer1m: 0.1,
    thinkingOutputUsdPer1m: 5.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1.0,
    downgradeTargetModelId: null,
    ...overrides,
  };
}

describe('WIF audience & Admin API token team scope contracts', () => {
  it('validates safe WIF audience URIs/identifiers on ServiceAccount create, update & entity schemas', () => {
    const validAudiences = [
      'https://portal.example.com',
      'https://portal.example.com/api/v1/broker/workload-exchange',
      'api://agy-gateway-prod',
      'urn:agy:workload:ci',
      '//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/ci/providers/github',
      'agy-workload-prod',
    ];
    for (const aud of validAudiences) {
      assert.equal(WifAudienceSchema.parse(aud), aud, `should accept '${aud}'`);
    }

    const created: CreateServiceAccountInput = CreateServiceAccountInputSchema.parse({
      name: 'CI Deploy Agent',
      orgId: 'org-1',
      buId: 'bu-eng',
      teamId: 'team-platform',
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:example-org/app:ref:refs/heads/main',
      wifAudience: '  https://portal.example.com  ',
      monthlyUsdLimit: 250,
    });
    assert.equal(created.wifAudience, 'https://portal.example.com');

    const clearedCreate = CreateServiceAccountInputSchema.parse({
      name: 'CI Deploy Agent',
      orgId: 'org-1',
      buId: 'bu-eng',
      teamId: 'team-platform',
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:example-org/app:*',
      wifAudience: '',
      monthlyUsdLimit: 250,
    });
    assert.equal(clearedCreate.wifAudience, null);

    const updated: UpdateServiceAccountInput = UpdateServiceAccountInputSchema.parse({
      wifAudience: 'api://agy-workload',
    });
    assert.equal(updated.wifAudience, 'api://agy-workload');

    const clearedUpdate = UpdateServiceAccountInputSchema.parse({ wifAudience: '' });
    assert.equal(clearedUpdate.wifAudience, null);

    const entity: ServiceAccount = ServiceAccountSchema.parse({
      saId: 'sa-ci-1',
      name: 'CI Deploy Agent',
      description: null,
      ownerUserId: 'usr-1',
      orgId: 'org-1',
      buId: 'bu-eng',
      teamId: 'team-platform',
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:example-org/app:*',
      wifAudience: 'https://portal.example.com',
      allowedCidrs: [],
      allowedModelIds: null,
      monthlyUsdLimit: 250,
      status: 'active',
      expiresAt: null,
      lastUsedAt: null,
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z',
    });
    assert.equal(entity.wifAudience, 'https://portal.example.com');

    // Backward compatible when wifAudience is omitted on stored entity
    const legacyEntity = ServiceAccountSchema.parse({
      ...entity,
      wifAudience: undefined,
    });
    assert.equal(legacyEntity.wifAudience, undefined);

    // Rejects unsafe or oversized audiences
    for (const badAudience of [
      'a'.repeat(257),
      'bad audience with spaces',
      'https://portal.example.com\r\nX-Injected: 1',
      'https://user:pass@portal.example.com',
      'javascript:alert(1)',
      'data:text/plain,hello',
      'file:///etc/passwd',
      '${WIF_AUDIENCE}',
      'os.environ/WIF_AUDIENCE',
      '<script>evil</script>',
    ]) {
      assert.equal(
        CreateServiceAccountInputSchema.safeParse({
          name: 'CI Deploy Agent',
          orgId: 'org-1',
          buId: 'bu-eng',
          teamId: 'team-platform',
          wifIssuer: 'https://token.actions.githubusercontent.com',
          wifSubjectPattern: 'repo:example-org/app:*',
          wifAudience: badAudience,
          monthlyUsdLimit: 250,
        }).success,
        false,
        `CreateServiceAccountInputSchema must reject wifAudience='${badAudience}'`,
      );
      assert.equal(
        UpdateServiceAccountInputSchema.safeParse({ wifAudience: badAudience }).success,
        false,
        `UpdateServiceAccountInputSchema must reject wifAudience='${badAudience}'`,
      );
    }
  });

  it('supports optional teamId on AdminApiToken and CreateAdminApiTokenInput schemas', () => {
    const createInput: CreateAdminApiTokenInput = CreateAdminApiTokenInputSchema.parse({
      name: 'Team Automation PAT',
      role: 'team_manager',
      buId: 'bu-eng',
      teamId: '  team-platform  ',
      scopes: ['budgets:read', 'topups:approve'],
    });
    assert.equal(createInput.teamId, 'team-platform');

    const clearedInput = CreateAdminApiTokenInputSchema.parse({
      name: 'Org PAT',
      role: 'org_admin',
      teamId: '',
    });
    assert.equal(clearedInput.teamId, null);

    const token: AdminApiToken = AdminApiTokenSchema.parse({
      tokenId: 'pat-1',
      name: 'Team Automation PAT',
      tokenPrefix: 'pat_agy_123456',
      role: 'team_manager',
      buId: 'bu-eng',
      teamId: 'team-platform',
      scopes: ['budgets:read'],
      ownerUserId: 'usr-1',
      expiresAt: null,
      lastUsedAt: null,
      status: 'active',
      createdAt: '2026-12-24T00:00:00Z',
    });
    assert.equal(token.teamId, 'team-platform');

    // Backward-compatible when teamId is omitted
    const legacyToken = AdminApiTokenSchema.parse({
      ...token,
      teamId: undefined,
    });
    assert.equal(legacyToken.teamId, undefined);
  });
});

describe('OpsSettings clean defaults, defaultDowngradeModelId & guardrail thresholds', () => {
  it('eliminates fake acme-enterprise.internal and .corp.internal defaults and exports canonical runaway defaults', () => {
    assert.deepEqual(DEFAULT_OPS_SETTINGS.alertEmailRecipients, []);
    assert.equal(DEFAULT_OPS_SETTINGS.defaultDowngradeModelId, null);
    assert.equal(DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD, 15);
    assert.equal(DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD, 30);
    assert.equal(DEFAULT_OPS_SETTINGS.runawayHourlyUsdThreshold, DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD);
    assert.equal(DEFAULT_OPS_SETTINGS.runawayHourlyReqThreshold, DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD);

    const serialized = JSON.stringify(DEFAULT_OPS_SETTINGS);
    assert.equal(serialized.includes('acme-enterprise.internal'), false);
    assert.equal(serialized.includes('.corp.internal'), false);

    // Defaults remain valid against OpsSettingsSchema
    const parsed = OpsSettingsSchema.parse({
      ...DEFAULT_OPS_SETTINGS,
      updatedAt: '2026-12-24T00:00:00Z',
    });
    assert.deepEqual(parsed.alertEmailRecipients, []);
    assert.equal(parsed.defaultDowngradeModelId, null);

    // Omitting defaultDowngradeModelId in legacy rows defaults cleanly to null
    const legacyParsed = OpsSettingsSchema.parse({
      ...DEFAULT_OPS_SETTINGS,
      defaultDowngradeModelId: undefined,
      updatedAt: '2026-12-24T00:00:00Z',
    });
    assert.equal(legacyParsed.defaultDowngradeModelId, null);
  });

  it('validates defaultDowngradeModelId on UpdateOpsSettingsInputSchema', () => {
    const updated: UpdateOpsSettingsInput = UpdateOpsSettingsInputSchema.parse({
      defaultDowngradeModelId: '  Claude-Haiku-5-5 ',
    });
    assert.equal(updated.defaultDowngradeModelId, 'claude-haiku-5-5');

    const cleared = UpdateOpsSettingsInputSchema.parse({ defaultDowngradeModelId: '' });
    assert.equal(cleared.defaultDowngradeModelId, null);

    const explicitNull = UpdateOpsSettingsInputSchema.parse({ defaultDowngradeModelId: null });
    assert.equal(explicitNull.defaultDowngradeModelId, null);

    for (const badId of ['../secret', 'os.environ/MODEL', 'has spaces', 'a']) {
      assert.equal(
        UpdateOpsSettingsInputSchema.safeParse({ defaultDowngradeModelId: badId }).success,
        false,
        `UpdateOpsSettingsInputSchema must reject defaultDowngradeModelId='${badId}'`,
      );
    }
  });
});

describe('Pricing catalog compatibility, utilization math & hasFallbackPricing contracts', () => {
  it('preserves canonical catalog exports and accurate computeUtilizationPct for uncapped vs frozen policies', () => {
    assert.equal(DEFAULT_MODEL_CATALOG.length, 12);
    assert.equal(DEFAULT_1P_MODEL_CATALOG.length, 5);
    assert.equal(Object.keys(DEFAULT_MODEL_PRICING_MAP).length, 12);

    const helium = DEFAULT_MODEL_PRICING_MAP['gemini-helium'];
    assert.ok(helium);
    assert.equal(helium.displayName, 'Gemini Helium');
    assert.equal(helium.provider, 'google');
    assert.equal(helium.tier, 'flash');
    assert.equal(helium.inputUsdPer1m, 1.5);
    assert.equal(helium.outputUsdPer1m, 7.5);
    assert.equal(helium.cachedInputUsdPer1m, 0.075);
    assert.equal(helium.thinkingOutputUsdPer1m, 7.5);
    for (const alias of [
      'gemini-helium',
      'gemini-helium-low',
      'gemini-helium-medium',
      'gemini-helium-high',
      'gemini-helium-xhigh',
      'gemini-4-helium',
      'gemini-4-helium-low',
      'gemini-4-helium-medium',
      'gemini-4-helium-high',
      'gemini-4-helium-xhigh',
      'vertex_ai/gemini-helium',
      'vertex_ai/gemini-4-helium-xhigh',
    ]) {
      assert.equal(resolveModelAlias(alias), 'gemini-helium', `alias ${alias} must resolve to gemini-helium`);
    }

    // Uncapped ($0 sentinel with monthlyUncapped=true) MUST return 0
    assert.equal(computeUtilizationPct(0, 0, true), 0);
    assert.equal(computeUtilizationPct(450, 0, true), 0);

    // Real $0 hard-stop freeze (monthlyUncapped=false) returns 100
    assert.equal(computeUtilizationPct(0, 0, false), 100);
    assert.equal(computeUtilizationPct(25, 0, false), 100);

    // Normal capped ratio
    assert.equal(computeUtilizationPct(45, 100, false), 45);
    assert.equal(computeUtilizationPct(125, 100, false), 125);
  });

  it('marks hasFallbackPricing accurately in computeCostBreakdown, computeUsageCost & schemas', () => {
    const known = computeCostBreakdown({
      modelId: 'gemini-4-neon',
      inputTokens: 100_000,
      outputTokens: 10_000,
    });
    assert.equal(known.hasFallbackPricing, false);

    const unknown = computeCostBreakdown({
      modelId: 'unlisted-partner-model-v9',
      inputTokens: 100_000,
      outputTokens: 10_000,
    });
    assert.equal(unknown.hasFallbackPricing, true);

    const unpricedUsage = computeUsageCost({
      requestedModel: 'unlisted-partner-model-v9',
      servedModel: 'unlisted-partner-model-v9',
      budgetAction: 'ALLOW',
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 10_000,
      thinkingTokens: 0,
      estimatedUsd: 0,
    });
    assert.equal(unpricedUsage.hasFallbackPricing, true);

    const settledUsage = computeUsageCost({
      requestedModel: 'unlisted-partner-model-v9',
      servedModel: 'unlisted-partner-model-v9',
      budgetAction: 'ALLOW',
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 10_000,
      thinkingTokens: 0,
      estimatedUsd: 0.42,
      hasSettledCost: true,
    });
    assert.equal(settledUsage.hasFallbackPricing, false);

    const event = FinOpsEventSchema.parse({
      eventId: 'ev-1',
      requestId: 'req-1',
      traceId: 'tr-1',
      eventTs: '2026-12-24T00:00:00Z',
      orgId: 'org-1',
      buId: 'bu-1',
      teamId: 'team-1',
      userId: 'usr-1',
      userEmail: 'dev@example.com',
      clientSurface: 'antigravity',
      requestedModel: 'unlisted-partner-model-v9',
      servedModel: 'unlisted-partner-model-v9',
      provider: 'vertex_partner',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 500,
      thinkingTokens: 0,
      costMicroUsd: 7000,
      estimatedUsd: 0.007,
      cacheSavingsUsd: 0,
      latencyMs: 250,
      httpStatus: 200,
      hasFallbackPricing: true,
    });
    assert.equal(event.hasFallbackPricing, true);

    const overview = OverviewStatsSchema.parse({
      billingMonth: '2026-12',
      generatedAt: '2026-12-24T00:00:00Z',
      kpis: {
        monthlySpendUsd: 10,
        orgMonthlyLimitUsd: 1000,
        orgUtilizationPct: 1,
        activeDowngradesCount: 0,
        activeBlocksCount: 0,
        pendingTopupsCount: 0,
        cacheSavingsUsd: 0,
        cacheHitRatePct: 0,
        totalRequestsMonth: 1,
        reconciliationStatus: 'NOT_CONFIGURED',
        reconciliationDriftPct: 0,
      },
      dailySeries: [],
      modelBreakdown: [],
      reconciliationRows: [],
      recentAlerts: [],
      pendingTopups: [],
      hasFallbackPricing: true,
    });
    assert.equal(overview.hasFallbackPricing, true);

    // Type-level check on optional hasFallbackPricing across FinOps/Chargeback/Tool response types
    const _effFlag: FinOpsEfficiencyResponse['hasFallbackPricing'] = true;
    const _cbFlag: ChargebackReportResponse['hasFallbackPricing'] = true;
    const _cbSummaryFlag: ChargebackReportResponse['summary']['hasFallbackPricing'] = true;
    const _toolFlag: ToolUsageAnalyticsResponse['hasFallbackPricing'] = true;
    const _toolSummaryFlag: ToolUsageAnalyticsResponse['summary']['hasFallbackPricing'] = true;
    assert.equal(_effFlag && _cbFlag && _cbSummaryFlag && _toolFlag && _toolSummaryFlag, true);
  });
});

describe('pickCheapestEconomyModel dynamic target resolution', () => {
  it('picks cheapest enabled active flash_lite/flash strictly cheaper than sourceModel', () => {
    const models: ModelCatalogEntry[] = [
      makeModel({ modelId: 'frontier-xl', tier: 'frontier', inputUsdPer1m: 8, outputUsdPer1m: 40 }),
      makeModel({ modelId: 'gemini-4-hydrogen', tier: 'flash', inputUsdPer1m: 1.5, outputUsdPer1m: 7.5 }),
      makeModel({ modelId: 'claude-haiku-5-5', tier: 'flash_lite', inputUsdPer1m: 0.1, outputUsdPer1m: 0.5 }),
      makeModel({ modelId: 'draft-free', tier: 'flash_lite', lifecycleStatus: 'draft', inputUsdPer1m: 0.01, outputUsdPer1m: 0.05 }),
      makeModel({ modelId: 'pilot-cheap', tier: 'flash_lite', lifecycleStatus: 'pilot', inputUsdPer1m: 0.02, outputUsdPer1m: 0.08 }),
      makeModel({ modelId: 'failed-cheap', tier: 'flash_lite', lastLiveTestStatus: 'failed', inputUsdPer1m: 0.02, outputUsdPer1m: 0.08 }),
      makeModel({ modelId: 'drifted-cheap', tier: 'flash_lite', routeSyncStatus: 'drift_missing_in_gateway', inputUsdPer1m: 0.02, outputUsdPer1m: 0.08 }),
    ];

    const picked = pickCheapestEconomyModel(models, { modelId: 'frontier-xl' });
    assert.equal(picked?.modelId, 'claude-haiku-5-5');
  });

  it('handles disabled gemini-4-hydrogen by picking another flash model or falling back to cheapest active pro model', () => {
    const noFlashCatalog: ModelCatalogEntry[] = [
      makeModel({ modelId: 'gemini-4-hydrogen', tier: 'flash', enabled: false, inputUsdPer1m: 1.5, outputUsdPer1m: 7.5 }),
      makeModel({ modelId: 'gemini-4-neon', tier: 'pro', enabled: true, inputUsdPer1m: 3.0, outputUsdPer1m: 15.0 }),
      makeModel({ modelId: 'claude-sonnet-5-5', tier: 'pro', enabled: true, inputUsdPer1m: 2.0, outputUsdPer1m: 10.0 }),
      makeModel({ modelId: 'gemini-4-argon', tier: 'frontier', enabled: true, inputUsdPer1m: 4.0, outputUsdPer1m: 20.0 }),
    ];

    const picked = pickCheapestEconomyModel(noFlashCatalog, { modelId: 'gemini-4-argon' });
    assert.equal(picked?.modelId, 'claude-sonnet-5-5');
  });

  it('returns null when gemini-4-hydrogen and all other active models are more expensive than sourceModel', () => {
    const models: ModelCatalogEntry[] = [
      makeModel({ modelId: 'gemini-4-hydrogen', tier: 'flash', inputUsdPer1m: 1.5, outputUsdPer1m: 7.5 }),
      makeModel({ modelId: 'grok-4.7', tier: 'pro', inputUsdPer1m: 2.0, outputUsdPer1m: 6.0 }),
      makeModel({ modelId: 'gemini-4-neon', tier: 'pro', inputUsdPer1m: 3.0, outputUsdPer1m: 15.0 }),
    ];

    // grok-4.7 ($2 in / $6 out) is cheaper than gemini-4-hydrogen ($1.5 in / $7.5 out)
    const forGrok = pickCheapestEconomyModel(models, {
      modelId: 'grok-4.7',
      inputUsdPer1m: 2.0,
      outputUsdPer1m: 6.0,
    });
    assert.equal(forGrok, null);

    // Custom source cheaper than every model in catalog
    const forUltraCheap = pickCheapestEconomyModel(models, {
      modelId: 'custom-nano',
      inputUsdPer1m: 0.05,
      outputUsdPer1m: 0.2,
    });
    assert.equal(forUltraCheap, null);

    // Empty catalog
    assert.equal(pickCheapestEconomyModel([], { modelId: 'gemini-4-argon' }), null);
  });

  it('rejects candidates with cheaper output but much higher combined input+output cost', () => {
    const models: ModelCatalogEntry[] = [
      makeModel({ modelId: 'source-m', tier: 'pro', inputUsdPer1m: 1.0, outputUsdPer1m: 10.0 }),
      makeModel({ modelId: 'skewed-m', tier: 'flash', inputUsdPer1m: 50.0, outputUsdPer1m: 9.0 }),
    ];
    assert.equal(pickCheapestEconomyModel(models, { modelId: 'source-m' }), null);
  });
});

describe('FinOps engine dynamic economy targets & assumptionLabel', () => {
  const frontierRow = {
    modelId: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    provider: 'anthropic' as const,
    tier: 'frontier' as const,
    requestCount: 40,
    requestSharePct: 20,
    totalUsd: 400,
    spendSharePct: 80,
    spendToVolumeRatio: 4.0,
    totalTokens: 10_000_000,
    effectiveUsdPer1mTokens: 40,
    cacheHitRatePct: 50,
    missedCacheSavingsUsd: 0,
    thinkingTokens: 0,
    thinkingCostUsd: 0,
    thinkingCostSharePct: 0,
    thinkingToOutputRatio: 0,
    avgInputTokens: 20_000,
    longContextRequests: 0,
    longContextCostUsd: 0,
  };

  it('uses live models catalog dynamically in generateFinOpsRecommendations and returns assumptionLabel', () => {
    const customCatalog: ModelCatalogEntry[] = [
      makeModel({
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        tier: 'flash',
        enabled: false,
        inputUsdPer1m: 1.5,
        outputUsdPer1m: 7.5,
      }),
      makeModel({
        modelId: 'custom-eco-flash',
        displayName: 'Custom Eco Flash',
        provider: 'vertex_partner',
        tier: 'flash_lite',
        enabled: true,
        inputUsdPer1m: 0.4,
        outputUsdPer1m: 2.0,
      }),
      makeModel({
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        tier: 'frontier',
        enabled: true,
        inputUsdPer1m: 4.0,
        outputUsdPer1m: 20.0,
      }),
    ];

    const recs = generateFinOpsRecommendations({
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Example Corp',
      monthlyMultiplier: 1,
      cacheTargetPct: 70,
      totalUsd: 500,
      totalRequests: 200,
      cacheHitRatePct: 70,
      missedCacheOpportunityUsd: 0,
      thinkingTaxUsd: 0,
      thinkingCostSharePct: 0,
      longContextCliffRequests: 0,
      longContextCliffUsd: 0,
      modelEfficiency: [frontierRow],
      runawayBursts: [],
      underUtilizedScopes: [],
      chronicTopUpScopes: [],
      idlePhase1KeysCount: 0,
      models: customCatalog,
    });

    const routingRec = recs.find((r) => r.category === 'model_routing');
    assert.ok(routingRec, 'expected a model_routing recommendation');
    assert.equal(routingRec.assumptionLabel, '40% of frontier');
    assert.ok(routingRec.detail.includes('Custom Eco Flash'));
    assert.equal(routingRec.detail.includes('Gemini 4 Hydrogen'), false);
    // Opus out=$20, Custom Eco Flash out=$2 => rateRatio = 1 - 2/20 = 0.9 => 400 * 0.4 * 0.9 = $144
    assert.equal(routingRec.estimatedMonthlySavingsUsd, 144);
  });

  it('omits routing recommendation when live models catalog has no model cheaper than source', () => {
    const expensiveOnlyCatalog: ModelCatalogEntry[] = [
      makeModel({
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        tier: 'frontier',
        enabled: true,
        inputUsdPer1m: 4.0,
        outputUsdPer1m: 20.0,
      }),
      makeModel({
        modelId: 'ultra-expensive-frontier',
        displayName: 'Ultra Expensive',
        provider: 'openai',
        tier: 'frontier',
        enabled: true,
        inputUsdPer1m: 10.0,
        outputUsdPer1m: 50.0,
      }),
    ];

    const recs = generateFinOpsRecommendations({
      scopeType: 'org',
      scopeId: 'org-1',
      scopeName: 'Example Corp',
      monthlyMultiplier: 1,
      cacheTargetPct: 70,
      totalUsd: 500,
      totalRequests: 200,
      cacheHitRatePct: 70,
      missedCacheOpportunityUsd: 0,
      thinkingTaxUsd: 0,
      thinkingCostSharePct: 0,
      longContextCliffRequests: 0,
      longContextCliffUsd: 0,
      modelEfficiency: [frontierRow],
      runawayBursts: [],
      underUtilizedScopes: [],
      chronicTopUpScopes: [],
      idlePhase1KeysCount: 0,
      models: expensiveOnlyCatalog,
    });

    assert.equal(recs.some((r) => r.category === 'model_routing'), false);
  });

  it('dynamically resolves economy target in simulateWhatIfScenario and computeCombinedMonthlySavings without hardcoding gemini-4-hydrogen', () => {
    const liveModels: ModelCatalogEntry[] = [
      makeModel({
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        tier: 'flash',
        enabled: false,
        inputUsdPer1m: 1.5,
        outputUsdPer1m: 7.5,
      }),
      makeModel({
        modelId: 'custom-flash-lite',
        displayName: 'Custom Flash Lite',
        tier: 'flash_lite',
        enabled: true,
        inputUsdPer1m: 0.2,
        outputUsdPer1m: 1.0,
        cachedInputUsdPer1m: 0.02,
        thinkingOutputUsdPer1m: 1.0,
      }),
    ];

    const baselineWithoutTargets: WhatIfBaseline = {
      periodDays: 30,
      monthlyMultiplier: 1,
      currentMonthlyRunRateUsd: 400,
      currentCacheHitRatePct: 20,
      currentThinkingCostUsd: 100,
      currentFrontierUsd: 400,
      activeUsersCount: 2,
      activeUserMonthlySpendsUsd: [250, 150],
      models: [
        {
          modelId: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5',
          tier: 'frontier',
          requestCount: 100,
          uncachedInputTokens: 20_000_000,
          cachedInputTokens: 5_000_000,
          outputTokens: 10_000_000,
          thinkingTokens: 5_000_000,
          inputCostUsd: 80,
          cachedInputCostUsd: 1,
          outputCostUsd: 219,
          thinkingCostUsd: 100,
          totalUsd: 400,
          inputUsdPer1m: 4.0,
          cachedInputUsdPer1m: 0.2,
          outputUsdPer1m: 20.0,
          thinkingOutputUsdPer1m: 20.0,
        },
      ],
      targetEconomyModels: [],
    };

    const sim = simulateWhatIfScenario(
      baselineWithoutTargets,
      {
        frontierShiftPct: 50,
        targetEconomyModelId: '',
        targetCacheHitPct: 20,
        thinkingReductionPct: 0,
        simulatedUserMonthlyCapUsd: null,
      },
      liveModels,
    );
    // Shifted 50% of $400 = $200; target cost at custom-flash-lite: (10M*0.2 + 2.5M*0.02 + 5M*1.0 + 2.5M*1.0)/1M = $9.55
    // Savings = 200 - 9.55 = $190.45 (much higher than hardcoded gemini-4-hydrogen ~$128.66)
    assert.equal(sim.savingsByLever.modelRoutingUsd, 190.45);

    // computeCombinedMonthlySavings prefers cheapest economy model over hardcoded gemini-4-hydrogen
    const baselineWithBoth: WhatIfBaseline = {
      ...baselineWithoutTargets,
      targetEconomyModels: [
        {
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          inputUsdPer1m: 1.5,
          cachedInputUsdPer1m: 0.075,
          outputUsdPer1m: 7.5,
          thinkingOutputUsdPer1m: 7.5,
        },
        {
          modelId: 'custom-flash-lite',
          displayName: 'Custom Flash Lite',
          inputUsdPer1m: 0.2,
          cachedInputUsdPer1m: 0.02,
          outputUsdPer1m: 1.0,
          thinkingOutputUsdPer1m: 1.0,
        },
      ],
    };

    const activeRecs: FinOpsRecommendation[] = [
      {
        id: 'rec-model-routing-claude-opus-5-5',
        category: 'model_routing',
        severity: 'high',
        title: 'Right-size Claude Opus 5.5',
        detail: 'Route 40% to Custom Flash Lite',
        estimatedMonthlySavingsUsd: 152,
        assumptionLabel: '40% of frontier',
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Example Corp',
        actionLabel: 'Plan a change',
        actionTarget: 'simulator',
      },
      {
        id: 'rec-prompt-cache-org-1',
        category: 'prompt_cache',
        severity: 'medium',
        title: 'Cache lift',
        detail: 'Improve cache hit',
        estimatedMonthlySavingsUsd: 40,
        scopeType: 'org',
        scopeId: 'org-1',
        scopeName: 'Example Corp',
        actionLabel: 'Simulate Cache Lift',
        actionTarget: 'simulator',
      },
    ];

    const combined = computeCombinedMonthlySavings(
      { whatIfBaseline: baselineWithBoth, cacheTargetPct: 70 },
      activeRecs,
    );
    const routingPart = combined.parts.find((p) => p.category === 'model_routing');
    assert.ok(routingPart);
    // At 40% shift to custom-flash-lite ($1/1M out), routing savings is ~$152 (vs ~$103 if gemini-4-hydrogen were hardcoded)
    assert.ok(
      routingPart.usd > 140,
      `expected routing savings using cheapest target (>140), got ${routingPart.usd}`,
    );
  });

  it('uses live catalog economy model name in buildDeveloperCoachingSummary', () => {
    const liveModels: ModelCatalogEntry[] = [
      makeModel({
        modelId: 'custom-fast-mini',
        displayName: 'Custom Fast Mini',
        tier: 'flash_lite',
        enabled: true,
        inputUsdPer1m: 0.15,
        outputUsdPer1m: 0.6,
      }),
      makeModel({
        modelId: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon',
        tier: 'frontier',
        enabled: true,
        inputUsdPer1m: 4.0,
        outputUsdPer1m: 20.0,
      }),
    ];

    const coaching = buildDeveloperCoachingSummary({
      mtdSpendUsd: 50,
      effectiveLimitUsd: 100,
      downgradePct: 90,
      hardStopPct: 100,
      daysElapsed: 10,
      daysInMonth: 30,
      todayKey: '2026-12-10',
      personalCacheHitRatePct: 60,
      teamAvgCacheHitPct: 60,
      thinkingCostSharePct: 55,
      longContextRequests: 0,
      totalRequests: 20,
      dailyBurn14d: [{ date: '2026-12-10', spendUsd: 5, requests: 2 }],
      topModels: [
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          provider: 'google',
          spendUsd: 40,
          spendSharePct: 80,
          requestSharePct: 25,
          requests: 5,
        },
      ],
      models: liveModels,
    });

    const thinkingTip = coaching.tips.find((t) => t.id === 'tip-thinking-high');
    const frontierTip = coaching.tips.find((t) => t.id === 'tip-frontier-heavy');
    assert.ok(thinkingTip?.detail.includes('Custom Fast Mini'));
    assert.ok(frontierTip?.detail.includes('Custom Fast Mini'));
    assert.equal(frontierTip?.detail.includes('Gemini 4 Hydrogen'), false);
  });

  it('honors defaultDowngradeModelId when valid and falls back gracefully when models catalog is omitted', () => {
    const catalog: ModelCatalogEntry[] = [
      makeModel({
        modelId: 'ultra-cheap-lite',
        displayName: 'Ultra Cheap Lite',
        tier: 'flash_lite',
        enabled: true,
        inputUsdPer1m: 0.1,
        outputUsdPer1m: 0.5,
      }),
      makeModel({
        modelId: 'preferred-workhorse',
        displayName: 'Preferred Workhorse',
        tier: 'flash',
        enabled: true,
        inputUsdPer1m: 1.0,
        outputUsdPer1m: 5.0,
      }),
      makeModel({
        modelId: 'disabled-workhorse',
        displayName: 'Disabled Workhorse',
        tier: 'flash',
        enabled: false,
        inputUsdPer1m: 0.8,
        outputUsdPer1m: 4.0,
      }),
      makeModel({
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        tier: 'frontier',
        enabled: true,
        inputUsdPer1m: 4.0,
        outputUsdPer1m: 20.0,
      }),
    ];

    const baseCtx = {
      scopeType: 'org' as const,
      scopeId: 'org-1',
      scopeName: 'Example Corp',
      monthlyMultiplier: 1,
      cacheTargetPct: 70,
      totalUsd: 500,
      totalRequests: 200,
      cacheHitRatePct: 70,
      missedCacheOpportunityUsd: 0,
      thinkingTaxUsd: 0,
      thinkingCostSharePct: 0,
      longContextCliffRequests: 0,
      longContextCliffUsd: 0,
      modelEfficiency: [frontierRow],
      runawayBursts: [],
      underUtilizedScopes: [],
      chronicTopUpScopes: [],
      idlePhase1KeysCount: 0,
    };

    // Valid defaultDowngradeModelId overrides cheapest pick
    const withPreferred = generateFinOpsRecommendations({
      ...baseCtx,
      models: catalog,
      defaultDowngradeModelId: 'preferred-workhorse',
    }).find((r) => r.category === 'model_routing');
    assert.ok(withPreferred);
    assert.ok(withPreferred.detail.includes('Preferred Workhorse'));
    // 1 - 5/20 = 0.75 => 400 * 0.4 * 0.75 = $120
    assert.equal(withPreferred.estimatedMonthlySavingsUsd, 120);

    // Disabled defaultDowngradeModelId falls back cleanly to cheapest enabled active model
    const withDisabled = generateFinOpsRecommendations({
      ...baseCtx,
      models: catalog,
      defaultDowngradeModelId: 'disabled-workhorse',
    }).find((r) => r.category === 'model_routing');
    assert.ok(withDisabled);
    assert.ok(withDisabled.detail.includes('Ultra Cheap Lite'));

    // Omitting models catalog falls back gracefully using 1P default catalog
    const withoutCatalog = generateFinOpsRecommendations(baseCtx).find(
      (r) => r.category === 'model_routing',
    );
    assert.ok(withoutCatalog);
    assert.equal(withoutCatalog.assumptionLabel, '40% of frontier');
    assert.ok((withoutCatalog.estimatedMonthlySavingsUsd ?? 0) > 0);
  });
});
