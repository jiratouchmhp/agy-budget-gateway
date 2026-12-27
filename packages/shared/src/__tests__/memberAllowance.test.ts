import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BudgetPolicySchema,
  BulkApplyCapInputSchema,
  DEFAULT_MEMBER_DAILY_USD_LIMIT,
  DEFAULT_MEMBER_MONTHLY_USD_LIMIT,
  DEFAULT_OPS_SETTINGS,
  DeveloperAllowanceDefaultsResponseSchema,
  MEMBER_ALLOWANCE_PRESETS,
  ModelRoutingRulesResponseSchema,
  NO_DOWNGRADE_SENTINEL,
  OpsSettingsSchema,
  PersonalAllowanceMetaSchema,
  SharedPoolNoticeSchema,
  UpdateDeveloperAllowanceDefaultsResponseSchema,
  UpdateDeveloperAllowanceDefaultsSchema,
  UpdateModelRoutingRulesSchema,
  UpdateOpsSettingsInputSchema,
  UpsertBudgetPolicySchema,
  computeSafeDailyPace,
  resolveDowngradeModel,
  resolveEffectiveMemberAllowance,
  type BrokerUsageResponse,
  type ModelCatalogEntry,
  type PortalMeResponse,
} from '../index.js';

describe('memberAllowance constants, presets & downgrade sentinel', () => {
  it('exports canonical NO_DOWNGRADE_SENTINEL and 3 allowance presets', () => {
    assert.equal(NO_DOWNGRADE_SENTINEL, '__none__');
    assert.equal(DEFAULT_MEMBER_DAILY_USD_LIMIT, 25);
    assert.equal(DEFAULT_MEMBER_MONTHLY_USD_LIMIT, 200);
    assert.deepEqual(
      MEMBER_ALLOWANCE_PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        dailyUsdLimit: p.dailyUsdLimit,
        monthlyUsdLimit: p.monthlyUsdLimit,
      })),
      [
        { id: 'conservative', label: 'Conservative', dailyUsdLimit: 10, monthlyUsdLimit: 100 },
        { id: 'standard', label: 'Standard', dailyUsdLimit: 25, monthlyUsdLimit: 200 },
        { id: 'power', label: 'Power', dailyUsdLimit: 50, monthlyUsdLimit: 400 },
      ],
    );
  });

  it('treats NO_DOWNGRADE_SENTINEL as never-downgrade in resolveDowngradeModel', () => {
    const catalog: ModelCatalogEntry[] = [
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        provider: 'google',
        tier: 'flash',
        enabled: true,
        inputUsdPer1m: 0.5,
        outputUsdPer1m: 3.0,
        cachedInputUsdPer1m: 0.05,
        thinkingOutputUsdPer1m: 3.0,
        longContextThreshold: 200_000,
        longContextMultiplier: 1,
        downgradeTargetModelId: NO_DOWNGRADE_SENTINEL,
      },
    ];

    assert.equal(resolveDowngradeModel('gemini-4-hydrogen', undefined, catalog), null);
    assert.equal(
      resolveDowngradeModel('gemini-4-neon', { 'gemini-4-neon': NO_DOWNGRADE_SENTINEL }, catalog),
      null,
    );
  });
});

describe('resolveEffectiveMemberAllowance cascading inheritance', () => {
  it('falls back cleanly to daily-only ($25/day, monthly uncapped) when no policies or opsSettings exist', () => {
    const res = resolveEffectiveMemberAllowance();
    assert.deepEqual(res, {
      dailyUsdLimit: 25,
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
      source: 'org',
      sourceScopeId: null,
      sourceScopeName: 'Company default',
      inheritedDailyUsdLimit: 25,
      inheritedMonthlyUsdLimit: 0,
      inheritedMonthlyUncapped: true,
      inheritedFrom: 'org',
      inheritedFromName: 'Company default',
    });
  });

  it('falls back to opsSettings defaults and honors explicit null daily cap', () => {
    const fromOps = resolveEffectiveMemberAllowance({
      opsSettings: {
        defaultUserDailyUsdLimit: 30,
        defaultUserMonthlyUsdLimit: 250,
      },
      scopeNames: { orgName: 'Acme Corp', orgId: 'org-acme' },
    });
    assert.equal(fromOps.dailyUsdLimit, 30);
    assert.equal(fromOps.monthlyUsdLimit, 250);
    assert.equal(fromOps.monthlyUncapped, false);
    assert.equal(fromOps.source, 'org');
    assert.equal(fromOps.sourceScopeId, 'org-acme');
    assert.equal(fromOps.sourceScopeName, 'Acme Corp');

    const noDailyCap = resolveEffectiveMemberAllowance({
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: null,
        defaultMemberMonthlyUsdLimit: 300,
      },
      opsSettings: {
        defaultUserDailyUsdLimit: null,
        defaultUserMonthlyUsdLimit: 300,
      },
    });
    assert.equal(noDailyCap.dailyUsdLimit, null);
    assert.equal(noDailyCap.monthlyUsdLimit, 300);
    assert.equal(noDailyCap.inheritedDailyUsdLimit, null);
  });

  it('walks Team -> BU -> Org -> opsSettings with partial field inheritance', () => {
    const buOnlyDaily = resolveEffectiveMemberAllowance({
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUsdLimit: 200,
      },
      buPolicy: {
        scopeId: 'bu-eng',
        defaultMemberDailyUsdLimit: 35,
        defaultMemberMonthlyUsdLimit: null,
      },
      scopeNames: { orgName: 'Acme', buName: 'Engineering', teamName: 'Core' },
    });
    assert.equal(buOnlyDaily.dailyUsdLimit, 35);
    assert.equal(buOnlyDaily.monthlyUsdLimit, 200);
    assert.equal(buOnlyDaily.source, 'bu');
    assert.equal(buOnlyDaily.sourceScopeId, 'bu-eng');
    assert.equal(buOnlyDaily.sourceScopeName, 'Engineering');
    assert.equal(buOnlyDaily.inheritedFrom, 'bu');
    assert.equal(buOnlyDaily.inheritedFromName, 'Engineering');

    const teamDailyAndBuMonthly = resolveEffectiveMemberAllowance({
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUsdLimit: 200,
      },
      buPolicy: {
        scopeId: 'bu-eng',
        defaultMemberDailyUsdLimit: 35,
        defaultMemberMonthlyUsdLimit: 300,
      },
      teamPolicy: {
        scopeId: 'team-sre',
        defaultMemberDailyUsdLimit: 50,
        defaultMemberMonthlyUsdLimit: null,
      },
      scopeNames: { orgName: 'Acme', buName: 'Engineering', teamName: 'Platform SRE' },
    });
    assert.equal(teamDailyAndBuMonthly.dailyUsdLimit, 50);
    assert.equal(teamDailyAndBuMonthly.monthlyUsdLimit, 300);
    assert.equal(teamDailyAndBuMonthly.source, 'team');
    assert.equal(teamDailyAndBuMonthly.sourceScopeId, 'team-sre');
    assert.equal(teamDailyAndBuMonthly.sourceScopeName, 'Platform SRE');
    assert.equal(teamDailyAndBuMonthly.inheritedFrom, 'team');
    assert.equal(teamDailyAndBuMonthly.inheritedFromName, 'Platform SRE');
  });

  it('supports defaultMemberMonthlyUncapped and child scope re-capping an uncapped parent', () => {
    const teamUncapped = resolveEffectiveMemberAllowance({
      buPolicy: {
        scopeId: 'bu-eng',
        defaultMemberDailyUsdLimit: 40,
        defaultMemberMonthlyUsdLimit: 300,
      },
      teamPolicy: {
        scopeId: 'team-research',
        defaultMemberDailyUsdLimit: null,
        defaultMemberMonthlyUncapped: true,
      },
      scopeNames: { buName: 'Engineering', teamName: 'Applied Research' },
    });
    assert.equal(teamUncapped.dailyUsdLimit, 40);
    assert.equal(teamUncapped.monthlyUsdLimit, 0);
    assert.equal(teamUncapped.monthlyUncapped, true);
    assert.equal(teamUncapped.source, 'team');
    assert.equal(teamUncapped.inheritedMonthlyUncapped, true);

    const teamReCapped = resolveEffectiveMemberAllowance({
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUncapped: true,
      },
      teamPolicy: {
        scopeId: 'team-interns',
        defaultMemberMonthlyUsdLimit: 100,
        defaultMemberMonthlyUncapped: false,
      },
      scopeNames: { orgName: 'Acme', teamName: 'Intern Cohort' },
    });
    assert.equal(teamReCapped.dailyUsdLimit, 25);
    assert.equal(teamReCapped.monthlyUsdLimit, 100);
    assert.equal(teamReCapped.monthlyUncapped, false);
    assert.equal(teamReCapped.source, 'team');
  });

  it('honors $0 freeze limits without treating zero as unset', () => {
    const frozen = resolveEffectiveMemberAllowance({
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUsdLimit: 200,
      },
      teamPolicy: {
        scopeId: 'team-paused',
        defaultMemberDailyUsdLimit: 0,
        defaultMemberMonthlyUsdLimit: 0,
      },
    });
    assert.equal(frozen.dailyUsdLimit, 0);
    assert.equal(frozen.monthlyUsdLimit, 0);
    assert.equal(frozen.monthlyUncapped, false);
    assert.equal(frozen.source, 'team');
  });

  it('returns explicit custom user caps while preserving inherited baseline metadata', () => {
    const customUser = resolveEffectiveMemberAllowance({
      userPolicy: {
        scopeId: 'usr-123',
        allowanceSource: 'custom',
        dailyUsdLimit: 80,
        monthlyUsdLimit: 600,
        monthlyUncapped: false,
      },
      teamPolicy: {
        scopeId: 'team-sre',
        defaultMemberDailyUsdLimit: 50,
        defaultMemberMonthlyUsdLimit: 400,
      },
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUsdLimit: 200,
      },
      scopeNames: { orgName: 'Acme', teamName: 'Platform SRE' },
    });

    assert.deepEqual(customUser, {
      dailyUsdLimit: 80,
      monthlyUsdLimit: 600,
      monthlyUncapped: false,
      source: 'custom',
      sourceScopeId: 'usr-123',
      sourceScopeName: 'Custom override',
      inheritedDailyUsdLimit: 50,
      inheritedMonthlyUsdLimit: 400,
      inheritedMonthlyUncapped: false,
      inheritedFrom: 'team',
      inheritedFromName: 'Platform SRE',
    });

    // Inherited user ignores stale stored userPolicy limits and follows parent live
    const inheritedUser = resolveEffectiveMemberAllowance({
      userPolicy: {
        scopeId: 'usr-456',
        allowanceSource: 'inherited',
        dailyUsdLimit: 10,
        monthlyUsdLimit: 100,
      },
      teamPolicy: {
        scopeId: 'team-sre',
        defaultMemberDailyUsdLimit: 50,
        defaultMemberMonthlyUsdLimit: 400,
      },
      scopeNames: { teamName: 'Platform SRE' },
    });
    assert.equal(inheritedUser.source, 'team');
    assert.equal(inheritedUser.dailyUsdLimit, 50);
    assert.equal(inheritedUser.monthlyUsdLimit, 400);

    // Custom user with explicit null daily cap & uncapped monthly
    const customUncapped = resolveEffectiveMemberAllowance({
      userPolicy: {
        scopeId: 'usr-789',
        allowanceSource: 'custom',
        dailyUsdLimit: null,
        monthlyUsdLimit: 999,
        monthlyUncapped: true,
      },
      orgPolicy: {
        scopeId: 'org-acme',
        defaultMemberDailyUsdLimit: 25,
        defaultMemberMonthlyUsdLimit: 200,
      },
      scopeNames: { orgName: 'Acme' },
    });
    assert.equal(customUncapped.source, 'custom');
    assert.equal(customUncapped.dailyUsdLimit, null);
    assert.equal(customUncapped.monthlyUsdLimit, 0);
    assert.equal(customUncapped.monthlyUncapped, true);
    assert.equal(customUncapped.inheritedDailyUsdLimit, 25);
    assert.equal(customUncapped.inheritedMonthlyUsdLimit, 200);
    assert.equal(customUncapped.inheritedFrom, 'org');
    assert.equal(customUncapped.inheritedFromName, 'Acme');
  });
});

describe('computeSafeDailyPace', () => {
  it('computes inclusive days remaining and safe daily pace for standard calendar months', () => {
    const mid = computeSafeDailyPace({
      monthlySpendUsd: 80,
      monthlyLimitUsd: 200,
      now: new Date('2026-12-26T12:00:00Z'),
      timeZone: 'UTC',
    });
    // Dec 26, 27, 28, 29, 30, 31 => 6 days remaining; $120 / 6 = $20/day
    assert.deepEqual(mid, {
      daysRemainingInPeriod: 6,
      remainingMonthlyUsd: 120,
      safeDailyPaceUsd: 20,
    });

    const lastDay = computeSafeDailyPace({
      monthlySpendUsd: 150,
      monthlyLimitUsd: 200,
      now: new Date('2026-12-31T23:59:00Z'),
      timeZone: 'UTC',
    });
    assert.deepEqual(lastDay, {
      daysRemainingInPeriod: 1,
      remainingMonthlyUsd: 50,
      safeDailyPaceUsd: 50,
    });

    const leapFeb = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 100,
      now: new Date('2028-02-28T10:00:00Z'),
      timeZone: 'UTC',
    });
    assert.equal(leapFeb.daysRemainingInPeriod, 2);
    assert.equal(leapFeb.safeDailyPaceUsd, 50);

    const nonLeapFeb = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 100,
      now: new Date('2026-02-28T10:00:00Z'),
      timeZone: 'UTC',
    });
    assert.equal(nonLeapFeb.daysRemainingInPeriod, 1);
    assert.equal(nonLeapFeb.safeDailyPaceUsd, 100);
  });

  it('respects custom billingCycleStartDay and IANA timezones', () => {
    // Cycle starts on the 15th: Dec 10 is in Nov 15..Dec 14 (5 days left: Dec 10..14)
    const beforeCycleStart = computeSafeDailyPace({
      monthlySpendUsd: 100,
      monthlyLimitUsd: 200,
      now: new Date('2026-12-10T12:00:00Z'),
      timeZone: 'UTC',
      billingCycleStartDay: 15,
    });
    assert.deepEqual(beforeCycleStart, {
      daysRemainingInPeriod: 5,
      remainingMonthlyUsd: 100,
      safeDailyPaceUsd: 20,
    });

    // On Dec 15, new cycle Dec 15..Jan 14 (31 days inclusive)
    const onCycleStart = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 310,
      now: new Date('2026-12-15T12:00:00Z'),
      timeZone: 'UTC',
      billingCycleStartDay: 15,
    });
    assert.deepEqual(onCycleStart, {
      daysRemainingInPeriod: 31,
      remainingMonthlyUsd: 310,
      safeDailyPaceUsd: 10,
    });

    // 2026-12-31T20:00:00Z is already 2027-01-01 03:00 in Asia/Bangkok (UTC+7)
    const bangkokNewYear = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 310,
      now: new Date('2026-12-31T20:00:00Z'),
      timeZone: 'Asia/Bangkok',
    });
    assert.equal(bangkokNewYear.daysRemainingInPeriod, 31);
    assert.equal(bangkokNewYear.safeDailyPaceUsd, 10);

    // Invalid timezone gracefully falls back to UTC
    const invalidTz = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 100,
      now: new Date('2026-12-31T20:00:00Z'),
      timeZone: 'Mars/Olympus_Mons',
    });
    assert.equal(invalidTz.daysRemainingInPeriod, 1);
  });

  it('handles uncapped, null limit, frozen $0, and overspent states', () => {
    const uncapped = computeSafeDailyPace({
      monthlySpendUsd: 42,
      monthlyLimitUsd: 200,
      monthlyUncapped: true,
      now: new Date('2026-12-26T12:00:00Z'),
      timeZone: 'UTC',
    });
    assert.deepEqual(uncapped, {
      daysRemainingInPeriod: 6,
      remainingMonthlyUsd: null,
      safeDailyPaceUsd: null,
    });

    const nullLimit = computeSafeDailyPace({
      monthlySpendUsd: 42,
      monthlyLimitUsd: null,
      now: new Date('2026-12-26T12:00:00Z'),
      timeZone: 'UTC',
    });
    assert.deepEqual(nullLimit, {
      daysRemainingInPeriod: 6,
      remainingMonthlyUsd: null,
      safeDailyPaceUsd: null,
    });

    const overspent = computeSafeDailyPace({
      monthlySpendUsd: 245,
      monthlyLimitUsd: 200,
      now: new Date('2026-12-26T12:00:00Z'),
      timeZone: 'UTC',
    });
    assert.deepEqual(overspent, {
      daysRemainingInPeriod: 6,
      remainingMonthlyUsd: 0,
      safeDailyPaceUsd: 0,
    });

    const frozen = computeSafeDailyPace({
      monthlySpendUsd: 0,
      monthlyLimitUsd: 0,
      monthlyUncapped: false,
      now: new Date('2026-12-26T12:00:00Z'),
      timeZone: 'UTC',
    });
    assert.deepEqual(frozen, {
      daysRemainingInPeriod: 6,
      remainingMonthlyUsd: 0,
      safeDailyPaceUsd: 0,
    });
  });
});

describe('Budget policy, developer defaults, bulk apply & routing schemas', () => {
  it('validates new cascading allowance fields on BudgetPolicySchema and UpsertBudgetPolicySchema', () => {
    const parsedUpsert = UpsertBudgetPolicySchema.parse({
      monthlyUsdLimit: 5000,
      defaultMemberDailyUsdLimit: 35,
      defaultMemberMonthlyUsdLimit: 300,
      defaultMemberMonthlyUncapped: false,
      allowanceSource: 'inherited',
    });
    assert.equal(parsedUpsert.defaultMemberDailyUsdLimit, 35);
    assert.equal(parsedUpsert.defaultMemberMonthlyUsdLimit, 300);
    assert.equal(parsedUpsert.defaultMemberMonthlyUncapped, false);
    assert.equal(parsedUpsert.allowanceSource, 'inherited');

    const parsedPolicy = BudgetPolicySchema.parse({
      policyId: 'pol-1',
      scopeType: 'team',
      scopeId: 'team-sre',
      monthlyUsdLimit: 5000,
      dailyUsdLimit: null,
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
      downgradeMap: {},
      tempTopupUsd: 0,
      tempTopupExpiresAt: null,
      resetTimezone: 'UTC',
      defaultMemberDailyUsdLimit: 50,
      defaultMemberMonthlyUsdLimit: 400,
      defaultMemberMonthlyUncapped: false,
      allowanceSource: 'custom',
      updatedBy: 'admin@acme.example',
      updatedAt: '2026-12-26T00:00:00Z',
    });
    assert.equal(parsedPolicy.defaultMemberDailyUsdLimit, 50);
    assert.equal(parsedPolicy.allowanceSource, 'custom');

    assert.equal(
      UpsertBudgetPolicySchema.safeParse({
        monthlyUsdLimit: 100,
        allowanceSource: 'invalid_mode',
      }).success,
      false,
    );
    assert.equal(
      UpsertBudgetPolicySchema.safeParse({
        monthlyUsdLimit: 100,
        defaultMemberDailyUsdLimit: -5,
      }).success,
      false,
    );
  });

  it('validates orgWide and resetToInherited on BulkApplyCapInputSchema', () => {
    const orgWideApply = BulkApplyCapInputSchema.parse({
      orgWide: true,
      monthlyUsdLimit: 200,
      dailyCapMode: 'set',
      dailyUsdLimit: 25,
    });
    assert.equal(orgWideApply.orgWide, true);
    assert.equal(orgWideApply.monthlyUsdLimit, 200);

    const resetTeam = BulkApplyCapInputSchema.parse({
      teamId: 'team-sre',
      resetToInherited: true,
      dryRun: true,
    });
    assert.equal(resetTeam.resetToInherited, true);
    assert.equal(resetTeam.monthlyUsdLimit, undefined);

    const resetOrgWide = BulkApplyCapInputSchema.parse({
      orgWide: true,
      resetToInherited: true,
    });
    assert.equal(resetOrgWide.orgWide, true);
    assert.equal(resetOrgWide.resetToInherited, true);

    // Reject missing scope target
    assert.equal(
      BulkApplyCapInputSchema.safeParse({ monthlyUsdLimit: 200 }).success,
      false,
    );
    // Reject missing monthlyUsdLimit when neither resetToInherited nor monthlyUncapped is true
    assert.equal(
      BulkApplyCapInputSchema.safeParse({ teamId: 'team-sre' }).success,
      false,
    );
  });

  it('validates DeveloperAllowanceDefaults DTOs, SharedPoolNotice, and PersonalAllowanceMeta', () => {
    const updateInput = UpdateDeveloperAllowanceDefaultsSchema.parse({
      dailyUsdLimit: 25,
      monthlyUsdLimit: 200,
      monthlyUncapped: false,
      dryRun: true,
      resetCustomOverrides: false,
    });
    assert.equal(updateInput.dailyUsdLimit, 25);

    const defaultsPayload = {
      orgId: 'org-acme',
      orgName: 'Acme Corp',
      dailyUsdLimit: 25,
      monthlyUsdLimit: 200,
      monthlyUncapped: false,
      totalActiveUsers: 42,
      inheritingCompanyCount: 30,
      inheritingScopeOverrideCount: 8,
      customOverrideCount: 4,
      scopeOverrides: [
        {
          scopeType: 'team' as const,
          scopeId: 'team-sre',
          scopeName: 'Platform SRE',
          parentName: 'Engineering',
          dailyUsdLimit: 50,
          monthlyUsdLimit: 400,
          monthlyUncapped: false,
          activeUserCount: 8,
          inheritingUserCount: 8,
        },
      ],
    };
    assert.equal(DeveloperAllowanceDefaultsResponseSchema.parse(defaultsPayload).totalActiveUsers, 42);

    const updateResp = UpdateDeveloperAllowanceDefaultsResponseSchema.parse({
      ...defaultsPayload,
      dryRun: true,
      affectedCount: 30,
      preservedCustomCount: 4,
      preservedLowerOverrideCount: 8,
      sampleUsers: [
        {
          userId: 'usr-1',
          displayName: 'Alex Rivera',
          email: 'alex@acme.example',
          teamName: 'Core Platform',
          currentDailyUsd: 20,
          currentMonthlyUsd: 150,
          nextDailyUsd: 25,
          nextMonthlyUsd: 200,
        },
      ],
    });
    assert.equal(updateResp.affectedCount, 30);
    assert.equal(updateResp.sampleUsers?.length, 1);

    const notice = SharedPoolNoticeSchema.parse({
      scope: 'team',
      scopeName: 'Platform SRE',
      state: 'downgraded',
      downgradeModelName: 'Gemini 4 Hydrogen',
    });
    assert.equal(notice.state, 'downgraded');

    const meta = PersonalAllowanceMetaSchema.parse({
      source: 'team',
      sourceScopeName: 'Platform SRE',
      safeDailyPaceUsd: 18.5,
      daysRemainingInPeriod: 6,
    });
    assert.equal(meta.source, 'team');
  });

  it('validates defaultFallbackModelIds on OpsSettings and unified ModelRoutingRules schemas', () => {
    assert.deepEqual(DEFAULT_OPS_SETTINGS.defaultFallbackModelIds, []);
    const opsParsed = OpsSettingsSchema.parse({
      ...DEFAULT_OPS_SETTINGS,
      defaultFallbackModelIds: undefined,
      updatedAt: '2026-12-26T00:00:00Z',
    });
    assert.deepEqual(opsParsed.defaultFallbackModelIds, []);

    const opsUpdate = UpdateOpsSettingsInputSchema.parse({
      defaultFallbackModelIds: [' Gemini-4-Hydrogen ', 'gemini-4-hydrogen', 'Claude-Haiku-5-5'],
    });
    assert.deepEqual(opsUpdate.defaultFallbackModelIds, ['gemini-4-hydrogen', 'claude-haiku-5-5']);

    // Reject > 16 fallback models
    const tooMany = Array.from({ length: 17 }, (_, i) => `model-${i + 1}`);
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ defaultFallbackModelIds: tooMany }).success,
      false,
    );

    const routingUpdate = UpdateModelRoutingRulesSchema.parse({
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: ' Gemini-4-Hydrogen ',
      defaultFallbackModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
      downgradeThresholdPct: 90,
      overrides: [
        {
          modelId: 'Gemini-4-Hydrogen',
          downgradeTargetModelId: NO_DOWNGRADE_SENTINEL,
          fallbackModelIds: [],
        },
        {
          modelId: 'gemini-4-neon',
          downgradeTargetModelId: '',
          fallbackModelIds: ['Gemini-4-Hydrogen', 'gemini-4-hydrogen'],
        },
        {
          modelId: 'claude-opus-5-5',
          downgradeTargetModelId: 'claude-haiku-5-5',
          fallbackModelIds: ['gemini-4-neon'],
        },
      ],
    });
    assert.equal(routingUpdate.defaultDowngradeModelId, 'gemini-4-hydrogen');
    assert.equal(routingUpdate.overrides?.[0].downgradeTargetModelId, '__none__');
    assert.equal(routingUpdate.overrides?.[1].downgradeTargetModelId, null);
    assert.deepEqual(routingUpdate.overrides?.[1].fallbackModelIds, ['gemini-4-hydrogen']);

    // Reject self-downgrade override
    assert.equal(
      UpdateModelRoutingRulesSchema.safeParse({
        overrides: [{ modelId: 'gemini-4-neon', downgradeTargetModelId: 'gemini-4-neon' }],
      }).success,
      false,
    );
    // Reject invalid threshold percentage
    assert.equal(
      UpdateModelRoutingRulesSchema.safeParse({ downgradeThresholdPct: 0 }).success,
      false,
    );

    const routingResp = ModelRoutingRulesResponseSchema.parse({
      autoDowngradeEnabled: true,
      defaultDowngradeModelId: 'gemini-4-hydrogen',
      defaultFallbackModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
      downgradeThresholdPct: 90,
      items: [
        {
          modelId: 'gemini-4-neon',
          downgradeTargetModelId: null,
          fallbackModelIds: [],
          displayName: 'Gemini 4 Neon',
          provider: 'google',
          tier: 'pro',
          enabled: true,
          effectiveDowngradeModelId: 'gemini-4-hydrogen',
          effectiveDowngradeSource: 'global',
          effectiveFallbackModelIds: ['gemini-4-hydrogen', 'gemini-helium'],
          downgradeSavingsPct: 80,
        },
      ],
    });
    assert.equal(routingResp.items.length, 1);
  });

  it('supports optional sharedPoolNotice, allowanceMeta, and redacted fields on PortalMeResponse and BrokerUsageResponse', () => {
    const portalSample: Pick<
      PortalMeResponse,
      'sharedPoolNotice' | 'allowanceMeta' | 'team' | 'bu'
    > = {
      sharedPoolNotice: {
        scope: 'team',
        scopeName: 'Platform SRE',
        state: 'downgraded',
        downgradeModelName: 'Gemini 4 Hydrogen',
      },
      allowanceMeta: {
        source: 'org',
        sourceScopeName: 'Acme Corp',
        safeDailyPaceUsd: 20,
        daysRemainingInPeriod: 6,
      },
      team: {
        teamId: 'team-sre',
        managerEmail: 'mgr@acme.example',
        name: 'Platform SRE',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'downgraded',
        redacted: true,
      },
      bu: {
        buId: 'bu-eng',
        name: 'Engineering',
        monthlySpendUsd: 0,
        effectiveLimitUsd: 0,
        utilizationPct: 0,
        status: 'healthy',
        redacted: true,
      },
    };

    const brokerSample: Pick<
      BrokerUsageResponse,
      'sharedPoolNotice' | 'allowanceMeta' | 'limits'
    > = {
      sharedPoolNotice: null,
      allowanceMeta: {
        source: 'custom',
        sourceScopeName: 'Custom override',
        safeDailyPaceUsd: 25,
        daysRemainingInPeriod: 8,
      },
      limits: {
        daily: {
          scope: 'user_daily',
          label: 'Daily Personal',
          spendUsd: 5,
          limitUsd: 25,
          uncapped: false,
          utilizationPct: 20,
          remainingPct: 80,
          status: 'healthy',
          resetAtIso: '2026-12-27T00:00:00Z',
          downgradePct: 90,
          hardStopPct: 100,
          activeTopupUsd: 0,
        },
        monthly: {
          scope: 'user_monthly',
          label: 'Monthly Personal',
          spendUsd: 40,
          limitUsd: 200,
          uncapped: false,
          utilizationPct: 20,
          remainingPct: 80,
          status: 'healthy',
          resetAtIso: '2027-01-01T00:00:00Z',
          downgradePct: 90,
          hardStopPct: 100,
          activeTopupUsd: 0,
        },
        teamMonthly: {
          scope: 'team_monthly',
          label: 'Team Pool',
          spendUsd: 0,
          limitUsd: null,
          uncapped: false,
          utilizationPct: 0,
          remainingPct: 100,
          status: 'healthy',
          resetAtIso: '2027-01-01T00:00:00Z',
          downgradePct: 90,
          hardStopPct: 100,
          activeTopupUsd: 0,
          redacted: true,
        },
        buMonthly: {
          scope: 'bu_monthly',
          label: 'BU Pool',
          spendUsd: 0,
          limitUsd: null,
          uncapped: false,
          utilizationPct: 0,
          remainingPct: 100,
          status: 'healthy',
          resetAtIso: '2027-01-01T00:00:00Z',
          downgradePct: 90,
          hardStopPct: 100,
          activeTopupUsd: 0,
          redacted: true,
        },
      },
    };

    assert.equal(portalSample.team.redacted, true);
    assert.equal(brokerSample.limits.teamMonthly.redacted, true);
    assert.equal(brokerSample.limits.buMonthly.limitUsd, null);
  });
});
