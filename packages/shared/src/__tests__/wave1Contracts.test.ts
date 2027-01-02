import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MEMBER_DAILY_USD_LIMIT,
  DEFAULT_OPS_SETTINGS,
  DEFAULT_PAT_MAX_TTL_DAYS,
  DEFAULT_USER_DAILY_USD_LIMIT,
  DEFAULT_USER_MONTHLY_USD_LIMIT,
  MAX_PAT_TTL_DAYS,
  TopUpGrantSchema,
  TopUpRequestSchema,
  UpdateOpsSettingsInputSchema,
  isSafeHttpsIssuerUrl,
} from '../index.js';

describe('Wave 1 shared schemas and constants', () => {
  it('exports canonical default user budget and PAT TTL constants', () => {
    assert.equal(DEFAULT_USER_DAILY_USD_LIMIT, DEFAULT_MEMBER_DAILY_USD_LIMIT);
    assert.equal(DEFAULT_USER_MONTHLY_USD_LIMIT, 100);
    assert.equal(DEFAULT_OPS_SETTINGS.defaultUserDailyUsdLimit, DEFAULT_USER_DAILY_USD_LIMIT);
    assert.equal(DEFAULT_OPS_SETTINGS.defaultUserMonthlyUsdLimit, DEFAULT_USER_MONTHLY_USD_LIMIT);
    assert.equal(DEFAULT_PAT_MAX_TTL_DAYS, 90);
    assert.equal(MAX_PAT_TTL_DAYS, 365);
  });

  it('supports optional nullable targetPeriod on TopUpGrantSchema', () => {
    assert.equal(
      TopUpGrantSchema.parse({ amountUsd: 10, expiresAt: '2027-02-01T00:00:00Z' }).targetPeriod,
      undefined,
    );
    assert.equal(
      TopUpGrantSchema.parse({
        amountUsd: 10,
        expiresAt: '2027-02-01T00:00:00Z',
        targetPeriod: 'daily',
      }).targetPeriod,
      'daily',
    );
    assert.equal(
      TopUpGrantSchema.parse({
        amountUsd: 50,
        expiresAt: '2027-02-01T00:00:00Z',
        targetPeriod: 'monthly',
      }).targetPeriod,
      'monthly',
    );
    assert.equal(
      TopUpGrantSchema.parse({
        amountUsd: 25,
        expiresAt: '2027-02-01T00:00:00Z',
        targetPeriod: null,
      }).targetPeriod,
      null,
    );
    assert.equal(
      TopUpGrantSchema.safeParse({
        amountUsd: 25,
        expiresAt: '2027-02-01T00:00:00Z',
        targetPeriod: 'weekly',
      }).success,
      false,
    );
  });

  it('supports nullable requesterUserId and optional submittedByUserId on TopUpRequestSchema', () => {
    const base = {
      requestId: 'req-1',
      requesterUserId: null,
      submittedByUserId: 'usr-submitter',
      requesterEmail: 'deleted@example.com',
      requesterName: 'Former User',
      scopeType: 'team' as const,
      scopeId: 'team-1',
      scopeName: 'Platform',
      requestedUsd: 100,
      durationDays: 7,
      justification: 'Preserved after user deletion',
      status: 'approved' as const,
      approverEmail: 'approver@example.com',
      decisionNote: null,
      decidedAt: '2027-01-02T00:00:00Z',
      expiresAt: '2027-01-09T00:00:00Z',
      createdAt: '2027-01-01T00:00:00Z',
    };
    const parsed = TopUpRequestSchema.parse(base);
    assert.equal(parsed.requesterUserId, null);
    assert.equal(parsed.submittedByUserId, 'usr-submitter');
    assert.equal(TopUpRequestSchema.safeParse({ ...base, requesterUserId: '' }).success, false);
  });

  it('blocks non-public special-use IPv6 literals in isSafeHttpsIssuerUrl', () => {
    const blocked = [
      'https://[::8.8.8.8]/',
      'https://[64:ff9b::93.184.216.34]/',
      'https://[64:ff9b:1::1]/',
      'https://[100::1]/',
      'https://[2001::1]/',
      'https://[2001:2::1]/',
      'https://[2001:20::1]/',
      'https://[2001:db8::1]/',
      'https://[2002:c0a8:101::1]/',
      'https://[fec0::1]/',
      'https://[::ffff:0:93.184.216.34]/',
    ];
    for (const url of blocked) {
      assert.equal(isSafeHttpsIssuerUrl(url), false, `expected ${url} to be blocked`);
    }
    assert.equal(isSafeHttpsIssuerUrl('https://[2606:2800:220:1:248:1893:25c8:1946]/'), true);
  });

  it('rejects non-HTTPS or private Slack/Teams webhook URLs in UpdateOpsSettingsInputSchema', () => {
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({
        slackWebhookUrl: 'https://hooks.slack.com/services/T0/B0/abc',
        teamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/abc',
      }).success,
      true,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.parse({ slackWebhookUrl: '', teamsWebhookUrl: null })
        .slackWebhookUrl,
      null,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ slackWebhookUrl: 'http://hooks.slack.com/a' })
        .success,
      false,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ teamsWebhookUrl: 'https://169.254.169.254/hook' })
        .success,
      false,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.safeParse({ slackWebhookUrl: 'https://10.0.0.5/hook' }).success,
      false,
    );
  });
});
