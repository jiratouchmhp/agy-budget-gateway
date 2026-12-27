import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BrokerTopUpRequestSchema,
  CreateTopUpInputSchema,
  DEFAULT_DEVELOPER_ALLOWANCE,
  DEFAULT_MEMBER_MONTHLY_UNCAPPED,
  DEFAULT_OPS_SETTINGS,
  EmergencyTopUpInputSchema,
  LiveCapStatusResponseSchema,
  OpsSettingsSchema,
  SEGREGATION_OF_DUTIES_RULES,
  TopUpRequestSchema,
  UpdateOpsSettingsInputSchema,
  countMyRequestOutcomes,
  describeMyRequests,
  formatBlockReason,
} from '../index.js';

describe('formatBlockReason classifier and labels', () => {
  it('maps exact budget scope exhaustions to human-written labels', () => {
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'user_daily', httpStatus: 429 }),
      { category: 'budget', label: 'Daily allowance reached' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'team_monthly', httpStatus: 429 }),
      { category: 'budget', label: 'Team monthly pool reached' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'bu_monthly', httpStatus: 429 }),
      { category: 'budget', label: 'Business unit pool reached' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'org_monthly', httpStatus: 429 }),
      { category: 'budget', label: 'Organization pool reached' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'user_monthly', httpStatus: 429 }),
      { category: 'budget', label: 'Personal monthly ceiling reached' },
    );
  });

  it('distinguishes concurrency/rate limits, Model Armor, model policy, tool policy, and system sync', () => {
    assert.deepEqual(
      formatBlockReason({ errorCode: 'RATE_LIMIT_CONCURRENCY', triggeredScope: 'user_monthly', httpStatus: 429, budgetAction: 'BLOCK' }),
      { category: 'rate_limit', label: 'Too many parallel calls (retry in 5s)' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'RATE_LIMIT_RPM', httpStatus: 429 }),
      { category: 'rate_limit', label: 'Rate limit reached (retry shortly)' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'RATE_LIMIT_TPM', httpStatus: 429 }),
      { category: 'rate_limit', label: 'Rate limit reached (retry shortly)' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'MODEL_ARMOR_PROMPT_INJECTION', httpStatus: 400 }),
      { category: 'guardrail', label: 'Blocked by Model Armor' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'MODEL_DISABLED', httpStatus: 403 }),
      { category: 'model_policy', label: 'Model not allowed' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'MODEL_NOT_REGISTERED', httpStatus: 403 }),
      { category: 'model_policy', label: 'Model not allowed' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'MODEL_NOT_ALLOWED_FOR_SCOPE', httpStatus: 403 }),
      { category: 'model_policy', label: 'Model not allowed' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'MCP_SERVER_BLOCKED', httpStatus: 403 }),
      { category: 'tool_policy', label: 'Tool blocked by policy' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'TOOL_BLOCKED', httpStatus: 403 }),
      { category: 'tool_policy', label: 'Tool blocked by policy' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'POLICIES_NOT_READY', httpStatus: 503 }),
      { category: 'system', label: 'Gateway syncing policies' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'REDIS_UNAVAILABLE', httpStatus: 503 }),
      { category: 'system', label: 'Gateway syncing policies' },
    );
  });
});

describe('describeMyRequests & countMyRequestOutcomes', () => {
  it('never mislabels concurrency, Model Armor, or model policy blocks as budget caps', () => {
    const rateOnly = describeMyRequests(
      {
        total: 5,
        stopped: 0,
        blocked: 0,
        rateLimited: 2,
        failed: 0,
        cheaper: 0,
      },
      'en',
    );
    assert.equal(rateOnly, '**2 of your last 5** requests hit a rate or concurrency limit.');
    assert.ok(!rateOnly?.includes('budget cap'));

    const policyOnly = describeMyRequests(
      {
        total: 4,
        stopped: 0,
        blocked: 0,
        policyBlocked: 1,
        failed: 0,
        cheaper: 0,
      },
      'en',
    );
    assert.equal(policyOnly, '**1 of your last 4** requests was blocked by a model or tool policy.');
    assert.ok(!policyOnly?.includes('budget cap'));

    const fromRaw = describeMyRequests(
      {
        total: 3,
        stopped: 3, // Even if a caller passes legacy stopped count, raw requests classify accurately
        blocked: 0,
        failed: 0,
        cheaper: 0,
        requests: [
          { budgetAction: 'allowed', httpStatus: 200 },
          { budgetAction: 'blocked', errorCode: 'RATE_LIMIT_CONCURRENCY', triggeredScope: 'user_monthly', httpStatus: 429 },
          { budgetAction: 'blocked', errorCode: 'MODEL_DISABLED', httpStatus: 403 },
        ],
      },
      'en',
    );
    assert.equal(fromRaw, '**1 of your last 3** requests hit a rate or concurrency limit.');
    assert.ok(!fromRaw?.includes('budget cap'));

    const counts = countMyRequestOutcomes([
      { budgetAction: 'allowed', httpStatus: 200 },
      { budgetAction: 'blocked', errorCode: 'RATE_LIMIT_CONCURRENCY', httpStatus: 429 },
      { budgetAction: 'blocked', errorCode: 'MODEL_ARMOR_BLOCKED', httpStatus: 400 },
      { budgetAction: 'blocked', errorCode: 'MODEL_DISABLED', httpStatus: 403 },
      { budgetAction: 'blocked', errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'user_daily', httpStatus: 429 },
    ]);
    assert.deepEqual(counts, {
      total: 5,
      stopped: 1,
      blocked: 1,
      rateLimited: 1,
      policyBlocked: 1,
      failed: 0,
      cheaper: 0,
    });
  });
});

describe('Phase 2 shared defaults, schemas, and SoD rules', () => {
  it('defaults developer allowances to daily-only ($25/day, monthlyUncapped=true)', () => {
    assert.equal(DEFAULT_MEMBER_MONTHLY_UNCAPPED, true);
    assert.deepEqual(DEFAULT_DEVELOPER_ALLOWANCE, {
      dailyUsdLimit: 25,
      monthlyUsdLimit: 0,
      monthlyUncapped: true,
    });
  });

  it('defaults allowOrgAdminSelfApproval to true in OpsSettings and accepts toggles', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.allowOrgAdminSelfApproval, true);
    const parsed = OpsSettingsSchema.parse({
      ...DEFAULT_OPS_SETTINGS,
      allowOrgAdminSelfApproval: undefined,
      updatedAt: '2026-12-27T00:00:00Z',
    });
    assert.equal(parsed.allowOrgAdminSelfApproval, true);
    assert.equal(
      UpdateOpsSettingsInputSchema.parse({ allowOrgAdminSelfApproval: false }).allowOrgAdminSelfApproval,
      false,
    );
  });

  it('supports targetPeriod on top-up schemas and validates LiveCapStatusResponseSchema', () => {
    assert.equal(
      CreateTopUpInputSchema.parse({
        scopeType: 'user',
        scopeId: 'u-1',
        requestedUsd: 25,
        durationDays: 3,
        targetPeriod: 'daily',
        justification: 'Heavy agent refactor sprint',
      }).targetPeriod,
      'daily',
    );
    assert.equal(
      BrokerTopUpRequestSchema.parse({
        requestedUsd: 15,
        targetPeriod: 'daily',
        justification: 'Need extra daily headroom',
      }).targetPeriod,
      'daily',
    );
    assert.equal(
      EmergencyTopUpInputSchema.parse({
        scopeType: 'team',
        scopeId: 'team-1',
        amountUsd: 500,
        targetPeriod: 'monthly',
      }).targetPeriod,
      'monthly',
    );
    assert.equal(
      TopUpRequestSchema.parse({
        requestId: 'req-1',
        requesterUserId: 'u-1',
        requesterEmail: 'dev@acme.example',
        requesterName: 'Dev',
        scopeType: 'user',
        scopeId: 'u-1',
        scopeName: 'Dev',
        requestedUsd: 25,
        durationDays: 3,
        targetPeriod: 'daily',
        justification: 'Sprint boost',
        status: 'pending',
        approverEmail: null,
        decisionNote: null,
        decidedAt: null,
        expiresAt: null,
        createdAt: '2026-12-27T00:00:00Z',
      }).targetPeriod,
      'daily',
    );

    const liveCap = LiveCapStatusResponseSchema.parse({
      updatedAt: '2026-12-27T10:00:00Z',
      counts: {
        blockedUsers: 1,
        downgradedUsers: 0,
        nearCapUsers: 1,
        constrainedPools: 0,
        pendingRequests: 1,
        totalActiveUsers: 12,
      },
      users: [
        {
          userId: 'u-1',
          email: 'dev@acme.example',
          displayName: 'Dev',
          role: 'developer',
          buId: 'bu-1',
          buName: 'Engineering',
          teamId: 'team-1',
          teamName: 'Core',
          status: 'blocked',
          effectiveStatus: 'blocked',
          limitingScope: 'user_daily',
          dailySpendUsd: 25.4,
          dailyInflightUsd: 0,
          dailyLimitUsd: 25,
          dailyUtilizationPct: 101.6,
          monthlySpendUsd: 42.1,
          monthlyLimitUsd: 0,
          monthlyUncapped: true,
          monthlyUtilizationPct: 0,
          activeTopupUsd: 0,
          topupExpiresAt: null,
          lastBlockAt: '2026-12-27T09:55:00Z',
          lastBlockErrorCode: 'BUDGET_EXCEEDED',
          lastBlockScope: 'user_daily',
          lastBlockCategory: 'budget',
          lastBlockReason: 'Daily allowance reached',
          pendingRequestId: 'req-1',
          pendingRequestedUsd: 25,
        },
      ],
      pools: [],
    });
    assert.equal(liveCap.counts.blockedUsers, 1);
  });

  it('documents org_admin audited self-approval vs strict SoD for BU/team managers in SEGREGATION_OF_DUTIES_RULES', () => {
    const rule = SEGREGATION_OF_DUTIES_RULES.find((r) => r.id === 'no_self_approval_or_emergency_topup');
    assert.ok(rule);
    assert.ok(/Business unit admins and team managers/i.test(rule.description));
    assert.ok(/Organization admins may approve their own requests/i.test(rule.description));
  });
});
