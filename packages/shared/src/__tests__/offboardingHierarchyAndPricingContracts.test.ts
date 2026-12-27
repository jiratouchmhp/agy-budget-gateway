import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AddUserMembershipInputSchema,
  DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER,
  DeleteImpactScopeTypeSchema,
  IdpSyncPerSourceResultSchema,
  IdpSyncPlannedActionSchema,
  IdpSyncResultSchema,
  IdpTestUserResolutionPreviewSchema,
  RevokeUserResponseSchema,
  ScopeDeleteImpactSchema,
  UpdateUserInputSchema,
  UserNodeSchema,
  UserOffboardImpactSchema,
  UserSchema,
  UserTeamMembershipSchema,
  UserTeamMembershipSourceSchema,
  UserTeamMembershipTypeSchema,
  computeCostBreakdown,
  computeCostMicroUsd,
  type AddUserMembershipInput,
  type IdpSyncPerSourceResult,
  type IdpSyncPlannedAction,
  type IdpSyncResult,
  type IdpTestUserResolutionPreview,
  type RevokeUserResponse,
  type ScopeDeleteImpact,
  type User,
  type UserOffboardImpact,
  type UserTeamMembership,
} from '../index.js';
import { DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER as PRICING_DEFAULT_MAX_PARALLEL } from '../pricing.js';

const BASE_USER = {
  userId: 'usr-dev-1',
  idpProvider: 'entra_id' as const,
  idpSubject: 'entra:oid-dev-1',
  email: 'dev1@corp.example',
  displayName: 'Alex Rivera',
  orgId: 'org-acme',
  buId: 'bu-eng',
  teamId: 'team-platform',
  role: 'developer' as const,
  status: 'active' as const,
  lastIdpSyncAt: '2026-12-27T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-27T00:00:00.000Z',
};

describe('DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER constant', () => {
  it('exports default concurrency cap of 6 from both package root and pricing subpath', () => {
    assert.equal(DEFAULT_MAX_PARALLEL_REQUESTS_PER_USER, 6);
    assert.equal(PRICING_DEFAULT_MAX_PARALLEL, 6);
  });
});

describe('Pricing alignment with Gateway _compute_cost_micro_usd (long-context cached tokens)', () => {
  it('applies longContextMultiplier to cachedTokens and cacheSavings when prompt exceeds threshold (gpt-6.3-astra)', () => {
    // gpt-6.3-astra: input=$8/1M, output=$40/1M, cached=$0.40/1M, threshold=272k, multiplier=2.0
    const breakdown = computeCostBreakdown({
      modelId: 'gpt-6.3-astra',
      inputTokens: 300_000,
      cachedTokens: 50_000,
      outputTokens: 10_000,
    });

    assert.equal(breakdown.longContextApplied, true);
    assert.equal(breakdown.multiplier, 2.0);
    assert.equal(breakdown.billableInputTokens, 250_000);
    assert.equal(breakdown.cachedInputTokens, 50_000);
    assert.equal(breakdown.inputCostMicroUsd, 4_000_000);
    assert.equal(breakdown.cachedInputCostMicroUsd, 40_000);
    assert.equal(breakdown.outputCostMicroUsd, 800_000);
    assert.equal(breakdown.thinkingCostMicroUsd, 0);
    assert.equal(breakdown.costMicroUsd, 4_840_000);
    assert.equal(
      computeCostMicroUsd({
        modelId: 'gpt-6.3-astra',
        inputTokens: 300_000,
        cachedTokens: 50_000,
        outputTokens: 10_000,
      }),
      4_840_000,
    );
    // Counterfactual uncached cost for 50k cached tokens at 2x = 50_000 * 8.0 * 2.0 = 800_000
    assert.equal(breakdown.cacheSavingsMicroUsd, 760_000);
    assert.equal(breakdown.cachedInputCostMicroUsd + breakdown.cacheSavingsMicroUsd, 800_000);
  });

  it('does not apply longContextMultiplier at exact threshold boundary (strict > matching Gateway)', () => {
    const atBoundary = computeCostBreakdown({
      modelId: 'gpt-6.3-astra',
      inputTokens: 272_000,
      cachedTokens: 50_000,
      outputTokens: 10_000,
    });

    assert.equal(atBoundary.longContextApplied, false);
    assert.equal(atBoundary.multiplier, 1.0);
    assert.equal(atBoundary.inputCostMicroUsd, 1_776_000);
    assert.equal(atBoundary.cachedInputCostMicroUsd, 20_000);
    assert.equal(atBoundary.outputCostMicroUsd, 400_000);
    assert.equal(atBoundary.costMicroUsd, 2_196_000);
    assert.equal(atBoundary.cacheSavingsMicroUsd, 380_000);
  });

  it('applies 5x long-context multiplier across input, cached, output, and thinking tokens (claude-haiku-5-5)', () => {
    // claude-haiku-5-5: input=$0.10/1M, output=$0.50/1M, cached=$0.01/1M, thinking=$0.50/1M, threshold=100k, mult=5.0
    const breakdown = computeCostBreakdown({
      modelId: 'claude-haiku-5-5',
      inputTokens: 150_000,
      cachedTokens: 50_000,
      outputTokens: 10_000,
      thinkingTokens: 5_000,
    });

    assert.equal(breakdown.longContextApplied, true);
    assert.equal(breakdown.multiplier, 5.0);
    assert.equal(breakdown.inputCostMicroUsd, 50_000);
    assert.equal(breakdown.cachedInputCostMicroUsd, 2_500);
    assert.equal(breakdown.outputCostMicroUsd, 25_000);
    assert.equal(breakdown.thinkingCostMicroUsd, 12_500);
    assert.equal(breakdown.costMicroUsd, 90_000);
    assert.equal(breakdown.cacheSavingsMicroUsd, 22_500);
    assert.equal(breakdown.cachedInputCostMicroUsd + breakdown.cacheSavingsMicroUsd, 25_000);
  });

  it('matches Gateway math for custom pricingEntry overrides with long-context cached tokens', () => {
    const breakdown = computeCostBreakdown({
      modelId: 'custom-long-ctx-model',
      inputTokens: 250_000,
      cachedTokens: 100_000,
      outputTokens: 20_000,
      thinkingTokens: 10_000,
      pricingEntry: {
        inputUsdPer1m: 3.0,
        outputUsdPer1m: 15.0,
        cachedInputUsdPer1m: 0.3,
        thinkingOutputUsdPer1m: 15.0,
        longContextThreshold: 200_000,
        longContextMultiplier: 2.0,
      },
    });

    assert.equal(breakdown.longContextApplied, true);
    assert.equal(breakdown.hasFallbackPricing, false);
    assert.equal(breakdown.inputCostMicroUsd, 900_000);
    assert.equal(breakdown.cachedInputCostMicroUsd, 60_000);
    assert.equal(breakdown.outputCostMicroUsd, 600_000);
    assert.equal(breakdown.thinkingCostMicroUsd, 300_000);
    assert.equal(breakdown.costMicroUsd, 1_860_000);
    assert.equal(breakdown.cacheSavingsMicroUsd, 540_000);
  });
});

describe('UserTeamMembership, AddUserMembershipInput & User offboarding/multi-team contracts', () => {
  it('validates UserTeamMembershipSchema and AddUserMembershipInputSchema', () => {
    assert.equal(UserTeamMembershipTypeSchema.parse('primary'), 'primary');
    assert.equal(UserTeamMembershipTypeSchema.parse('secondary'), 'secondary');
    assert.equal(UserTeamMembershipTypeSchema.safeParse('guest').success, false);

    assert.equal(UserTeamMembershipSourceSchema.parse('manual'), 'manual');
    assert.equal(UserTeamMembershipSourceSchema.parse('idp_group'), 'idp_group');
    assert.equal(UserTeamMembershipSourceSchema.safeParse('scim').success, false);

    const membership: UserTeamMembership = UserTeamMembershipSchema.parse({
      membershipId: 'mem-1',
      userId: 'usr-dev-1',
      orgId: 'org-acme',
      buId: 'bu-data',
      teamId: 'team-ml',
      teamName: 'ML Platform',
      buName: 'Data & AI',
      membershipType: 'secondary',
      scopeRole: 'developer',
      source: 'idp_group',
      idpMappingId: 'map-ml-1',
      createdAt: '2026-12-27T01:00:00.000Z',
      updatedAt: '2026-12-27T01:00:00.000Z',
    });
    assert.equal(membership.membershipType, 'secondary');
    assert.equal(membership.source, 'idp_group');

    const minimalMembership: UserTeamMembership = UserTeamMembershipSchema.parse({
      membershipId: 'mem-2',
      userId: 'usr-dev-1',
      orgId: 'org-acme',
      buId: 'bu-eng',
      teamId: 'team-platform',
      membershipType: 'primary',
      source: 'manual',
      createdAt: '2026-12-27T01:00:00.000Z',
      updatedAt: '2026-12-27T01:00:00.000Z',
    });
    assert.equal(minimalMembership.teamName, undefined);
    assert.equal(minimalMembership.scopeRole, undefined);

    const addInput: AddUserMembershipInput = AddUserMembershipInputSchema.parse({
      teamId: '  team-ml  ',
      membershipType: 'secondary',
      scopeRole: null,
    });
    assert.equal(addInput.teamId, 'team-ml');
    assert.equal(addInput.membershipType, 'secondary');
    assert.equal(addInput.scopeRole, null);

    const addMinimal: AddUserMembershipInput = AddUserMembershipInputSchema.parse({
      teamId: 'team-ml',
    });
    assert.equal(addMinimal.membershipType, undefined);

    assert.equal(AddUserMembershipInputSchema.safeParse({ teamId: '   ' }).success, false);
    assert.equal(
      AddUserMembershipInputSchema.safeParse({ teamId: 'team-ml', membershipType: 'invalid' })
        .success,
      false,
    );
  });

  it('keeps UserSchema & UserNodeSchema backwards-compatible while supporting offboarding and memberships', () => {
    const legacyUser: User = UserSchema.parse(BASE_USER);
    assert.equal(legacyUser.offboardedAt, undefined);
    assert.equal(legacyUser.secondaryTeamIds, undefined);
    assert.equal(legacyUser.memberships, undefined);

    const enrichedUser: User = UserSchema.parse({
      ...BASE_USER,
      status: 'offboarded',
      statusSource: 'admin',
      offboardedAt: '2026-12-27T03:00:00.000Z',
      offboardedReason: 'Departure completed',
      secondaryTeamIds: ['team-ml', 'team-security'],
      memberships: [
        {
          membershipId: 'mem-primary',
          userId: 'usr-dev-1',
          orgId: 'org-acme',
          buId: 'bu-eng',
          teamId: 'team-platform',
          teamName: 'Platform',
          buName: 'Engineering',
          membershipType: 'primary',
          scopeRole: null,
          source: 'manual',
          idpMappingId: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-27T03:00:00.000Z',
        },
        {
          membershipId: 'mem-sec-1',
          userId: 'usr-dev-1',
          orgId: 'org-acme',
          buId: 'bu-data',
          teamId: 'team-ml',
          membershipType: 'secondary',
          source: 'idp_group',
          idpMappingId: 'map-ml',
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-27T03:00:00.000Z',
        },
      ],
    });
    assert.equal(enrichedUser.offboardedAt, '2026-12-27T03:00:00.000Z');
    assert.equal(enrichedUser.offboardedReason, 'Departure completed');
    assert.deepEqual(enrichedUser.secondaryTeamIds, ['team-ml', 'team-security']);
    assert.equal(enrichedUser.memberships?.length, 2);

    const updateParsed = UpdateUserInputSchema.parse({
      status: 'offboarded',
      offboardedReason: '  Contractor engagement ended  ',
    });
    assert.equal(updateParsed.offboardedReason, 'Contractor engagement ended');

    // Verify UserNodeSchema inherits the additive user fields cleanly
    const nodeParsed = UserNodeSchema.parse({
      ...BASE_USER,
      offboardedAt: null,
      offboardedReason: null,
      secondaryTeamIds: ['team-ml'],
      memberships: [],
      userStatus: 'active',
      activeKeyCount: 1,
      policy: {
        policyId: 'pol-1',
        scopeType: 'user',
        scopeId: 'usr-dev-1',
        monthlyUsdLimit: 100,
        dailyUsdLimit: 25,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        downgradeMap: {},
        tempTopupUsd: 0,
        tempTopupExpiresAt: null,
        resetTimezone: 'UTC',
        updatedBy: 'admin@corp.example',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      monthlySpendUsd: 12,
      monthlySpendMicroUsd: 12_000_000,
      inflightUsd: 0,
      baseLimitUsd: 100,
      activeTopupUsd: 0,
      effectiveLimitUsd: 100,
      topupExpiresAt: null,
      dailySpendUsd: 2,
      dailyLimitUsd: 25,
      utilizationPct: 12,
      dailyUtilizationPct: 8,
      status: 'healthy',
      requestCount: 10,
      downgradedCount: 0,
      blockedCount: 0,
    });
    assert.deepEqual(nodeParsed.secondaryTeamIds, ['team-ml']);
  });
});

describe('UserOffboardImpact, ScopeDeleteImpact & RevokeUserResponse contracts', () => {
  it('validates UserOffboardImpactSchema and rejects negative counts', () => {
    const impact: UserOffboardImpact = UserOffboardImpactSchema.parse({
      userId: 'usr-lead-1',
      email: 'lead@corp.example',
      displayName: 'Jordan Lee',
      status: 'active',
      activeDevicesCount: 2,
      activeKeysCount: 1,
      activeAdminTokensCount: 3,
      ownedServiceAccountsCount: 2,
      ownedServiceAccountNames: ['ci-runner-sa', 'nightly-eval-sa'],
      pendingTopupRequestsCount: 1,
      managedTeams: [{ teamId: 'team-platform', name: 'Platform' }],
      managedBus: [{ buId: 'bu-eng', name: 'Engineering' }],
      secondaryMembershipCount: 2,
      isLastActiveOrgAdmin: false,
    });
    assert.equal(impact.activeAdminTokensCount, 3);
    assert.equal(impact.managedTeams.length, 1);
    assert.equal(impact.managedBus.length, 1);

    assert.equal(
      UserOffboardImpactSchema.safeParse({
        ...impact,
        activeDevicesCount: -1,
      }).success,
      false,
    );
  });

  it('validates ScopeDeleteImpactSchema across org, bu, and team scopes', () => {
    for (const scope of ['org', 'bu', 'team'] as const) {
      assert.equal(DeleteImpactScopeTypeSchema.parse(scope), scope);
    }
    assert.equal(DeleteImpactScopeTypeSchema.safeParse('user').success, false);

    const buImpact: ScopeDeleteImpact = ScopeDeleteImpactSchema.parse({
      scopeType: 'bu',
      scopeId: 'bu-eng',
      name: 'Engineering',
      childTeamCount: 3,
      userCount: 42,
      activeUserCount: 39,
      offboardedUserCount: 3,
      secondaryMembershipCount: 5,
      idpMappingCount: 4,
      serviceAccountCount: 2,
      pendingTopupCount: 1,
      requiresReassignment: true,
      isLastProtected: false,
      protectedReason: null,
    });
    assert.equal(buImpact.serviceAccountCount, 2);
    assert.equal(buImpact.requiresReassignment, true);

    const lastOrgImpact: ScopeDeleteImpact = ScopeDeleteImpactSchema.parse({
      scopeType: 'org',
      scopeId: 'org-acme',
      name: 'Acme Corp',
      childTeamCount: 3,
      userCount: 42,
      activeUserCount: 39,
      offboardedUserCount: 3,
      secondaryMembershipCount: 5,
      idpMappingCount: 4,
      serviceAccountCount: 2,
      pendingTopupCount: 0,
      requiresReassignment: false,
      isLastProtected: true,
      protectedReason: 'Cannot delete the only organization.',
    });
    assert.equal(lastOrgImpact.isLastProtected, true);
    assert.equal(lastOrgImpact.protectedReason, 'Cannot delete the only organization.');

    assert.equal(
      ScopeDeleteImpactSchema.safeParse({
        ...buImpact,
        scopeType: 'user',
      }).success,
      false,
    );
    assert.equal(
      ScopeDeleteImpactSchema.safeParse({
        ...buImpact,
        idpMappingCount: -2,
      }).success,
      false,
    );
  });

  it('validates RevokeUserResponseSchema for both legacy and enriched offboarding counts', () => {
    const legacy: RevokeUserResponse = RevokeUserResponseSchema.parse({
      userId: 'usr-dev-1',
      email: 'dev1@corp.example',
      status: 'offboarded',
      revokedKeysCount: 1,
      revokedAt: '2026-12-27T03:00:00.000Z',
      reason: 'admin_manual_revocation',
    });
    assert.equal(legacy.revokedDevicesCount, undefined);

    const enriched: RevokeUserResponse = RevokeUserResponseSchema.parse({
      ...legacy,
      revokedDevicesCount: 2,
      revokedAdminTokensCount: 1,
      canceledTopupRequestsCount: 3,
      offboardedAt: '2026-12-27T03:00:00.000Z',
    });
    assert.equal(enriched.revokedDevicesCount, 2);
    assert.equal(enriched.revokedAdminTokensCount, 1);
    assert.equal(enriched.canceledTopupRequestsCount, 3);
    assert.equal(enriched.offboardedAt, '2026-12-27T03:00:00.000Z');
  });
});

describe('IdP multi-group & priority-tie preview/summary contracts', () => {
  it('supports optional multi-group and tie fields on IdpSyncResult, per-source results, planned actions & resolution preview', () => {
    const plannedAction: IdpSyncPlannedAction = IdpSyncPlannedActionSchema.parse({
      email: 'matrix@corp.example',
      action: 'update',
      fromTeam: 'team-platform',
      toTeam: 'team-platform',
      fromRole: 'developer',
      toRole: 'developer',
      reason: 'Matched 3 groups (priority tie resolved deterministically)',
      matchedRuleCount: 3,
      hasAmbiguousTie: true,
      secondaryTeamIds: ['team-ml', 'team-security'],
    });
    assert.equal(plannedAction.matchedRuleCount, 3);
    assert.equal(plannedAction.hasAmbiguousTie, true);
    assert.deepEqual(plannedAction.secondaryTeamIds, ['team-ml', 'team-security']);

    const perSource: IdpSyncPerSourceResult = IdpSyncPerSourceResultSchema.parse({
      sourceId: 'src-entra-1',
      sourceName: 'Entra ID',
      provider: 'entra_id',
      syncMode: 'directory_api_live',
      groupsDiscovered: 12,
      usersCreated: 1,
      usersUpdated: 4,
      usersOffboarded: 0,
      identitiesLinked: 5,
      secondaryIdentitiesUnlinked: 0,
      conflictsFlagged: 0,
      multiGroupMatches: 3,
      priorityTieWarnings: 1,
      warning: null,
    });
    assert.equal(perSource.multiGroupMatches, 3);
    assert.equal(perSource.priorityTieWarnings, 1);

    const syncResult: IdpSyncResult = IdpSyncResultSchema.parse({
      provider: 'entra_id',
      syncMode: 'directory_api_live',
      syncedAt: '2026-12-27T03:10:00.000Z',
      groupsDiscovered: 12,
      usersChecked: 50,
      usersCreated: 1,
      usersUpdated: 4,
      usersOffboarded: 0,
      keysRevoked: 0,
      warning: null,
      actionRequired: null,
      dryRun: true,
      multiGroupMatches: 3,
      priorityTieWarnings: 1,
      perSourceResults: [perSource],
      plannedActions: [plannedAction],
    });
    assert.equal(syncResult.multiGroupMatches, 3);
    assert.equal(syncResult.priorityTieWarnings, 1);
    assert.equal(syncResult.plannedActions?.length, 1);

    const preview: IdpTestUserResolutionPreview = IdpTestUserResolutionPreviewSchema.parse({
      email: 'matrix@corp.example',
      matchedGroups: ['eng-platform', 'data-ml'],
      resolvedMappingId: 'map-1',
      resolvedBuName: 'Engineering',
      resolvedTeamName: 'Platform',
      resolvedRole: 'developer',
      outcome: 'mapped',
      reason: 'Matched primary Platform + 1 secondary team',
      matchedRuleCount: 2,
      hasAmbiguousTie: false,
      secondaryTeamIds: ['team-ml'],
    });
    assert.equal(preview.matchedRuleCount, 2);
    assert.equal(preview.hasAmbiguousTie, false);
    assert.deepEqual(preview.secondaryTeamIds, ['team-ml']);
  });
});
