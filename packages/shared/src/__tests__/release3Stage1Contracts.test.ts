import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AlertChannelDeliveryEntrySchema,
  AlertChannelDeliveryMapSchema,
  AlertChannelHealthSummarySchema,
  BudgetAlertEventSchema,
  DecideTopUpInputSchema,
  OpsSettingsSchema,
  TeamSchema,
  TopUpRequestSchema,
  UpdateOpsSettingsInputSchema,
  formatBlockReason,
} from '../index.js';

describe('Release 3 Stage 1 shared contracts', () => {
  it('maps in-flight budget reservation block codes to plain human English without changing other codes', () => {
    const expected = {
      category: 'rate_limit',
      label: 'Too many calls are running at once. Try again in a few seconds.',
    };
    assert.deepEqual(
      formatBlockReason({
        errorCode: 'BUDGET_RESERVED_IN_FLIGHT',
        triggeredScope: 'user_daily',
        httpStatus: 429,
        budgetAction: 'BLOCK',
      }),
      expected,
    );
    assert.deepEqual(
      formatBlockReason({
        errorCode: 'CONCURRENCY_RESERVATION_LIMIT',
        triggeredScope: 'user_daily',
        httpStatus: 429,
        budgetAction: 'BLOCK',
      }),
      expected,
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: '  budget_reserved_in_flight  ', httpStatus: 429 }),
      expected,
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'RATE_LIMIT_CONCURRENCY', httpStatus: 429 }),
      { category: 'rate_limit', label: 'Too many parallel calls (retry in 5s)' },
    );
    assert.deepEqual(
      formatBlockReason({ errorCode: 'BUDGET_EXCEEDED', triggeredScope: 'user_daily', httpStatus: 429 }),
      { category: 'budget', label: 'Daily allowance reached' },
    );
  });

  it('validates pending billing cycle fields on OpsSettingsSchema and UpdateOpsSettingsInputSchema', () => {
    const defaults = OpsSettingsSchema.parse({
      modelArmorMode: 'enforce_mask',
      modelArmorTemplateId: 'tpl-1',
      failClosedOnRedisError: true,
      slackWebhookUrl: null,
      teamsWebhookUrl: null,
      alertEmailRecipients: [],
      defaultResetTimezone: 'UTC',
      gatewayPublicHost: 'https://gateway.acme.example',
      controlPlaneHost: 'https://portal.acme.example',
      promptAuditRetentionDays: 90,
      autoDowngradeEnabled: true,
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    assert.equal(defaults.pendingBillingCycleStartDay, null);
    assert.equal(defaults.pendingBillingCycleEffectiveAt, null);

    const scheduled = UpdateOpsSettingsInputSchema.parse({
      pendingBillingCycleStartDay: 15,
      pendingBillingCycleEffectiveAt: '2027-01-15T00:00:00.000Z',
    });
    assert.equal(scheduled.pendingBillingCycleStartDay, 15);
    assert.equal(scheduled.pendingBillingCycleEffectiveAt, '2027-01-15T00:00:00.000Z');

    const cleared = UpdateOpsSettingsInputSchema.parse({
      pendingBillingCycleStartDay: null,
      pendingBillingCycleEffectiveAt: null,
    });
    assert.equal(cleared.pendingBillingCycleStartDay, null);
    assert.equal(cleared.pendingBillingCycleEffectiveAt, null);

    const emptyStrCleared = UpdateOpsSettingsInputSchema.parse({
      pendingBillingCycleEffectiveAt: '',
    });
    assert.equal(emptyStrCleared.pendingBillingCycleEffectiveAt, null);

    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ pendingBillingCycleStartDay: 0 }).success,
      false,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ pendingBillingCycleStartDay: 29 }).success,
      false,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ pendingBillingCycleEffectiveAt: 'not-a-date' })
        .success,
      false,
    );
  });

  it('validates optional monthly ceiling overrides on DecideTopUpInputSchema', () => {
    const withNew = DecideTopUpInputSchema.parse({
      decision: 'approved',
      newMonthlyCeilingUsd: 2000,
    });
    assert.equal(withNew.newMonthlyCeilingUsd, 2000);

    const withIncrease = DecideTopUpInputSchema.parse({
      decision: 'approved',
      monthlyCeilingIncreaseUsd: 0,
    });
    assert.equal(withIncrease.monthlyCeilingIncreaseUsd, 0);

    const withNulls = DecideTopUpInputSchema.parse({
      decision: 'rejected',
      newMonthlyCeilingUsd: null,
      monthlyCeilingIncreaseUsd: null,
    });
    assert.equal(withNulls.newMonthlyCeilingUsd, null);
    assert.equal(withNulls.monthlyCeilingIncreaseUsd, null);

    for (const bad of [-1, -0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(
        DecideTopUpInputSchema.safeParse({ decision: 'approved', newMonthlyCeilingUsd: bad })
          .success,
        false,
        `expected newMonthlyCeilingUsd=${String(bad)} to fail`,
      );
      assert.equal(
        DecideTopUpInputSchema.safeParse({ decision: 'approved', monthlyCeilingIncreaseUsd: bad })
          .success,
        false,
        `expected monthlyCeilingIncreaseUsd=${String(bad)} to fail`,
      );
    }

    assert.equal(
      DecideTopUpInputSchema.safeParse({ decision: 'rejected', newMonthlyCeilingUsd: 1500 })
        .success,
      false,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({ decision: 'rejected', monthlyCeilingIncreaseUsd: 200 })
        .success,
      false,
    );

    // Mutual exclusion and upper bound (I9)
    assert.equal(
      DecideTopUpInputSchema.safeParse({
        decision: 'approved',
        newMonthlyCeilingUsd: 2000,
        monthlyCeilingIncreaseUsd: 100,
      }).success,
      false,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({
        decision: 'approved',
        newMonthlyCeilingUsd: 2000,
        monthlyCeilingIncreaseUsd: 0,
      }).success,
      false,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({
        decision: 'approved',
        newMonthlyCeilingUsd: 2000,
        monthlyCeilingIncreaseUsd: null,
      }).success,
      true,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({
        decision: 'approved',
        newMonthlyCeilingUsd: null,
        monthlyCeilingIncreaseUsd: 500,
      }).success,
      true,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({ decision: 'approved', newMonthlyCeilingUsd: 500_001 })
        .success,
      false,
    );
    assert.equal(
      DecideTopUpInputSchema.safeParse({ decision: 'approved', monthlyCeilingIncreaseUsd: 500_001 })
        .success,
      false,
    );
  });

  it('accepts team move provenance, top-up warning timestamp, alert digest timestamp, and channel health schemas', () => {
    const team = TeamSchema.parse({
      teamId: 'team-1',
      buId: 'bu-2',
      orgId: 'org-1',
      name: 'Payments',
      managerEmail: 'mgr@acme.example',
      litellmTeamId: null,
      active: true,
      movedFromBuId: 'bu-1',
      movedFromBuName: 'Core Platform',
      movedAt: '2026-12-30T01:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-30T01:00:00.000Z',
    });
    assert.equal(team.movedFromBuName, 'Core Platform');

    const topup = TopUpRequestSchema.parse({
      requestId: 'req-1',
      requesterUserId: 'usr-1',
      requesterEmail: 'dev@acme.example',
      requesterName: 'Dana Dev',
      scopeType: 'team',
      scopeId: 'team-1',
      scopeName: 'Payments',
      requestedUsd: 500,
      durationDays: 14,
      justification: 'Release load testing',
      status: 'approved',
      approverEmail: 'admin@acme.example',
      decisionNote: null,
      decidedAt: '2026-12-10T00:00:00.000Z',
      expiresAt: '2026-12-24T00:00:00.000Z',
      expiryWarningSentAt: '2026-12-22T00:00:00.000Z',
      createdAt: '2026-12-10T00:00:00.000Z',
    });
    assert.equal(topup.expiryWarningSentAt, '2026-12-22T00:00:00.000Z');

    const alert = BudgetAlertEventSchema.parse({
      alertId: 'alt-1',
      eventTs: '2026-12-30T02:00:00.000Z',
      scopeType: 'user_daily',
      scopeId: 'usr-1',
      scopeName: 'Dana Dev',
      thresholdPct: 85,
      actualPct: 86.2,
      spendUsd: 21.55,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: 'dev@acme.example',
      acknowledged: false,
      digestSentAt: '2026-12-30T08:00:00.000Z',
    });
    assert.equal(alert.digestSentAt, '2026-12-30T08:00:00.000Z');

    const entry = AlertChannelDeliveryEntrySchema.parse({
      status: 'failed',
      updatedAt: '2026-12-30T02:01:00.000Z',
      error: 'HTTP 503',
    });
    assert.equal(entry.error, 'HTTP 503');

    const map = AlertChannelDeliveryMapSchema.parse({
      slack: { status: 'sent', updatedAt: '2026-12-30T02:01:00.000Z' },
      teams: entry,
    });
    assert.equal(map.slack.status, 'sent');

    const health = AlertChannelHealthSummarySchema.parse({
      channel: 'teams',
      lastStatus: 'failed',
      lastSuccessAt: null,
      lastFailureAt: '2026-12-30T02:01:00.000Z',
      lastError: 'HTTP 503',
      recentFailureCount: 2,
      recentSuccessCount: 0,
    });
    assert.equal(health.recentFailureCount, 2);
  });
});
