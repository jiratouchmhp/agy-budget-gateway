import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdminApiTokenSchema,
  DEFAULT_OPS_SETTINGS,
  IdpConfigSchema,
  IdpSourceConfigSchema,
  IdpSourceStatusItemSchema,
  IdpStatusSummarySchema,
  ModelArmorToolResultPiActionSchema,
  OpsSettingsSchema,
  UpdateOpsSettingsInputSchema,
  type AdminApiToken,
  type BudgetCounterSnapshotEntry,
  type BudgetCounterSnapshotScopeType,
  type IdpConfig,
  type ModelArmorToolResultPiAction,
} from '../index.js';

describe('Release 1 Stage 1 shared contracts', () => {
  it('defaults modelArmorToolResultPiAction to leave_out and validates both enum values', () => {
    assert.equal(DEFAULT_OPS_SETTINGS.modelArmorToolResultPiAction, 'leave_out');
    const a: ModelArmorToolResultPiAction = ModelArmorToolResultPiActionSchema.parse('leave_out');
    const b: ModelArmorToolResultPiAction = ModelArmorToolResultPiActionSchema.parse('stop_call');
    assert.equal(a, 'leave_out');
    assert.equal(b, 'stop_call');
    assert.equal(ModelArmorToolResultPiActionSchema.safeParse('invalid_action').success, false);

    const parsedDefault = OpsSettingsSchema.parse({
      modelArmorMode: 'enforce_mask',
      modelArmorTemplateId: 'tpl-1',
      failClosedOnRedisError: true,
      slackWebhookUrl: null,
      teamsWebhookUrl: null,
      alertEmailRecipients: [],
      defaultResetTimezone: 'UTC',
      gatewayPublicHost: 'https://gateway.example.com',
      controlPlaneHost: 'https://portal.example.com',
      promptAuditRetentionDays: 90,
      autoDowngradeEnabled: true,
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    assert.equal(parsedDefault.modelArmorToolResultPiAction, 'leave_out');

    const parsedStop = OpsSettingsSchema.parse({
      ...parsedDefault,
      modelArmorToolResultPiAction: 'stop_call',
    });
    assert.equal(parsedStop.modelArmorToolResultPiAction, 'stop_call');

    const partialUpdate = UpdateOpsSettingsInputSchema.parse({ cacheTargetPct: 75 });
    assert.equal(partialUpdate.modelArmorToolResultPiAction, undefined);
    const explicitUpdate = UpdateOpsSettingsInputSchema.parse({
      modelArmorToolResultPiAction: 'stop_call',
    });
    assert.equal(explicitUpdate.modelArmorToolResultPiAction, 'stop_call');
  });

  it('supports optional ownerEmail and ownerDisplayName on AdminApiTokenSchema', () => {
    const token: AdminApiToken = AdminApiTokenSchema.parse({
      tokenId: 'tok-1',
      name: 'Automation',
      tokenPrefix: 'pat_agy_abcdef',
      role: 'org_admin',
      buId: null,
      scopes: ['budgets:read'],
      ownerUserId: 'user-1',
      ownerEmail: 'owner@acme.example',
      ownerDisplayName: 'Alex Owner',
      expiresAt: null,
      lastUsedAt: null,
      status: 'active',
      createdAt: '2026-12-30T00:00:00.000Z',
    });
    assert.equal(token.ownerEmail, 'owner@acme.example');
    assert.equal(token.ownerDisplayName, 'Alex Owner');

    const withoutOwner = AdminApiTokenSchema.parse({
      ...token,
      ownerUserId: null,
      ownerEmail: undefined,
      ownerDisplayName: undefined,
    });
    assert.equal(withoutOwner.ownerEmail, undefined);
  });

  it('supports BudgetCounterSnapshotScopeType and BudgetCounterSnapshotEntry', () => {
    const scopes: BudgetCounterSnapshotScopeType[] = [
      'user_daily',
      'user_monthly',
      'team_monthly',
      'bu_monthly',
      'org_monthly',
    ];
    const entry: BudgetCounterSnapshotEntry = {
      redisKey: 'agy:spend:user_daily:u1:2026-12-30',
      scopeType: scopes[0],
      scopeId: 'u1',
      periodKey: '2026-12-30',
      spendMicroUsd: 1_500_000,
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    assert.equal(entry.spendMicroUsd, 1_500_000);
    assert.equal(scopes.length, 5);
  });

  it('supports optional lastSyncFailedAt and lastSyncError across IdP schemas', () => {
    const cfg: IdpConfig = IdpConfigSchema.parse({
      activeProvider: 'standalone_local',
      entraTenantId: '',
      entraClientId: '',
      entraIssuerUrl: '',
      gcpClientId: '',
      gcpDomain: '',
      syncIntervalMinutes: 15,
      lastSyncAt: null,
      autoOffboardEnabled: false,
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    assert.equal(cfg.lastSyncFailedAt, null);
    assert.equal(cfg.lastSyncError, null);

    const src = IdpSourceConfigSchema.parse({
      sourceId: 'src-1',
      name: 'Primary',
      provider: 'entra_id',
      enabled: true,
      isPrimary: true,
      priority: 10,
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      lastSyncFailedAt: '2026-12-30T01:00:00.000Z',
      lastSyncError: 'Directory timed out',
    });
    assert.equal(src.lastSyncFailedAt, '2026-12-30T01:00:00.000Z');
    assert.equal(src.lastSyncError, 'Directory timed out');

    const statusItem = IdpSourceStatusItemSchema.parse({
      sourceId: 'src-1',
      name: 'Primary',
      provider: 'entra_id',
      enabled: true,
      isPrimary: true,
      priority: 10,
      allowedDomains: [],
      tenantOrDomain: 'acme.example',
      overallStatus: 'action_required',
      statusHeadline: 'Needs attention',
      remediation: null,
      mappedGroupsCount: 0,
      linkedUsersCount: 0,
      lastLiveTestAt: null,
      lastLiveTestStatus: null,
      lastLiveTestSummary: null,
      lastSyncAt: null,
      lastSyncMode: null,
      lastSyncGroupsDiscovered: null,
      lastOffboardSkippedReason: null,
      autoOffboardEnabled: false,
      syncIntervalMinutes: 15,
      unmappedUserPolicy: 'deny',
    });
    assert.equal(statusItem.lastSyncFailedAt, null);
    assert.equal(statusItem.lastSyncError, null);

    const summary = IdpStatusSummarySchema.parse({
      overallStatus: 'action_required',
      statusHeadline: 'Needs attention',
      statusDetail: 'Check directory',
      remediation: null,
      authMode: 'local_pilot',
      deploymentProfile: 'enterprise',
      activeProvider: 'standalone_local',
      primarySourceId: 'src-1',
      tenantOrDomain: 'acme.example',
      ssoReady: false,
      adminSsoVerified: false,
      lastVerifiedAdminSsoAt: null,
      lastVerifiedAdminSsoEmail: null,
      bootstrapAdminRetired: false,
      oidcRedirectUri: 'https://portal.example.com/callback',
      controlPlaneServiceAccountEmail: null,
      sources: [statusItem],
      enabledSourceCount: 1,
      multiIdpPolicies: {
        accountLinkingPolicy: 'verified_email',
        multiIdpConflictPolicy: 'source_priority',
        crossSourceOffboardPolicy: 'primary_authoritative',
      },
      directorySync: {
        mode: null,
        lastSyncAt: null,
        groupsDiscovered: 0,
        mappedGroupsCount: 0,
        activeUsersCount: 0,
        offboardedUsersCount: 0,
        multiSourceUsersCount: 0,
        identityConflictCount: 0,
        autoOffboardEnabled: false,
        syncIntervalMinutes: 15,
        lastOffboardSkippedReason: null,
        lastSyncFailedAt: '2026-12-30T01:00:00.000Z',
        lastSyncError: 'Directory timed out',
      },
      lastLiveTest: {
        testedAt: null,
        status: null,
        summary: null,
      },
      partnerFederation: {
        totalCount: 0,
        enabledCount: 0,
      },
    });
    assert.equal(summary.directorySync.lastSyncFailedAt, '2026-12-30T01:00:00.000Z');
    assert.equal(summary.directorySync.lastSyncError, 'Directory timed out');
  });
});
