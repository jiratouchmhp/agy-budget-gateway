import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_LAPTOP_SAFETY_POLICY,
  DEFAULT_OPS_SETTINGS,
  LAPTOP_SAFETY_JS_EXECUTION_POLICIES,
  LAPTOP_SAFETY_PERMISSION_PRESETS,
  LAPTOP_SAFETY_REMOTE_PERMISSION_PRESETS,
  LaptopSafetyPolicySchema,
  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
  OpsSettingsSchema,
  PROJECT_TEAM_ID_HEADER,
  PersonalUsageTeamOptionSchema,
  ProjectTeamIdSchema,
  ScopeTypeSchema,
  UpdateOpsSettingsInputSchema,
  buildAntigravityAdminSafetySettings,
  cloneLaptopSafetyPolicy,
  isValidActuationAllowedUrlPattern,
  type AntigravityAdminSafetySettings,
  type BrokerPersonalUsageResponse,
  type LaptopSafetyPolicy,
  type PersonalUsageTeamOption,
  type PortalMeResponse,
} from '../index.js';

describe('Features Stage 1 shared contracts (#92 laptop safety, #93 project budgets)', () => {
  it('defaults LaptopSafetyPolicy permissionPreset to default (not request_review or turbo)', () => {
    assert.equal(MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY, '1.5.30');
    assert.deepEqual(LAPTOP_SAFETY_PERMISSION_PRESETS, ['request_review', 'default', 'turbo']);
    assert.deepEqual(LAPTOP_SAFETY_REMOTE_PERMISSION_PRESETS, [
      'request_review',
      'default',
      'auto',
      'turbo',
    ]);
    assert.deepEqual(LAPTOP_SAFETY_JS_EXECUTION_POLICIES, [
      'disabled',
      'request_review',
      'not_enforced',
    ]);
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.agentControls.permissionPreset, 'default');
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.browserControls.browserEnabled, true);
    assert.equal(
      DEFAULT_LAPTOP_SAFETY_POLICY.browserControls.javascriptExecutionPolicy,
      'not_enforced',
    );
    assert.deepEqual(DEFAULT_LAPTOP_SAFETY_POLICY.browserControls.actuationAllowedUrls, []);
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.mcpControls.mcpEnabled, true);
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.mcpControls.mcpAllowlist, null);
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.pluginControls.pluginsDisabled, false);
    assert.equal(DEFAULT_LAPTOP_SAFETY_POLICY.pluginControls.marketplaceDisabled, false);
    assert.deepEqual(DEFAULT_OPS_SETTINGS.laptopSafetyPolicy, DEFAULT_LAPTOP_SAFETY_POLICY);

    const parsedEmpty: LaptopSafetyPolicy = LaptopSafetyPolicySchema.parse({});
    assert.deepEqual(parsedEmpty, DEFAULT_LAPTOP_SAFETY_POLICY);

    const cloneA = cloneLaptopSafetyPolicy();
    cloneA.browserControls.actuationAllowedUrls.push('https://docs.example.com/*');
    assert.deepEqual(DEFAULT_LAPTOP_SAFETY_POLICY.browserControls.actuationAllowedUrls, []);
  });

  it('validates actuationAllowedUrls, mcpAllowlist normalization, and duplicate server IDs', () => {
    assert.equal(isValidActuationAllowedUrlPattern('https://*.example.com/*'), true);
    assert.equal(isValidActuationAllowedUrlPattern('https://docs.example.com'), true);
    assert.equal(isValidActuationAllowedUrlPattern('http://localhost:3000/*'), true);
    assert.equal(isValidActuationAllowedUrlPattern('https://[::1]:8443/app/*'), true);
    assert.equal(isValidActuationAllowedUrlPattern('javascript:alert(1)'), false);
    assert.equal(isValidActuationAllowedUrlPattern('file:///etc/passwd'), false);
    assert.equal(isValidActuationAllowedUrlPattern('https://user:pass@example.com/*'), false);
    assert.equal(isValidActuationAllowedUrlPattern('https://'), false);
    assert.equal(isValidActuationAllowedUrlPattern('https://*evil.com/*'), false);
    assert.equal(isValidActuationAllowedUrlPattern('https://example.com:99999/*'), false);
    assert.equal(isValidActuationAllowedUrlPattern('https://example.com/#frag'), false);

    assert.equal(
      LaptopSafetyPolicySchema.safeParse({
        agentControls: { permissionPreset: 'off' },
      }).success,
      false,
    );
    assert.equal(
      LaptopSafetyPolicySchema.safeParse({
        browserControls: { actuationAllowedUrls: ['javascript:alert(1)'] },
      }).success,
      false,
    );
    assert.equal(
      LaptopSafetyPolicySchema.safeParse({
        mcpControls: {
          mcpAllowlist: {
            mcpServers: {
              local_servers: [{ id: 'dup' }, { id: 'dup' }],
            },
          },
        },
      }).success,
      false,
    );
    assert.equal(
      LaptopSafetyPolicySchema.safeParse({
        mcpControls: {
          mcpAllowlist: {
            mcpServers: {
              remote_servers: [{ id: 'bad', url: 'https://user:pw@mcp.example.com/mcp' }],
            },
          },
        },
      }).success,
      false,
    );

    const parsed = LaptopSafetyPolicySchema.parse({
      agentControls: { permissionPreset: 'request_review', remotePermissionPreset: 'auto' },
      browserControls: {
        browserEnabled: true,
        javascriptExecutionPolicy: 'request_review',
        actuationAllowedUrls: [' https://*.example.com/* ', 'https://*.example.com/*'],
      },
      mcpControls: {
        mcpEnabled: true,
        mcpAllowlist: { mcpServers: { local_servers: [], remote_servers: [] } },
      },
      pluginControls: {
        pluginsDisabled: true,
        marketplaceDisabled: false,
      },
    });
    assert.deepEqual(parsed.browserControls.actuationAllowedUrls, ['https://*.example.com/*']);
    assert.equal(parsed.mcpControls.mcpAllowlist, null);
    assert.equal(parsed.pluginControls.marketplaceDisabled, false);
  });

  it('renders safety-only admin_settings.json without null mcpAllowlist and aligns marketplaceDisabled', () => {
    const renderedDefault: AntigravityAdminSafetySettings = buildAntigravityAdminSafetySettings();
    assert.deepEqual(Object.keys(renderedDefault).sort(), [
      'agentControls',
      'browserControls',
      'mcpControls',
      'pluginControls',
    ]);
    assert.equal('mcpAllowlist' in renderedDefault.mcpControls, false);
    assert.equal('remotePermissionPreset' in renderedDefault.agentControls, false);

    const withServers: LaptopSafetyPolicy = LaptopSafetyPolicySchema.parse({
      agentControls: { permissionPreset: 'request_review' },
      browserControls: {
        browserEnabled: false,
        javascriptExecutionPolicy: 'disabled',
        actuationAllowedUrls: ['https://*.example.com/*'],
      },
      mcpControls: {
        mcpEnabled: true,
        mcpAllowlist: {
          mcpServers: {
            local_servers: [{ id: 'repo-tools', command: 'node', args: ['server.js'] }],
            remote_servers: [{ id: 'docs-mcp', url: 'https://mcp.example.com/mcp' }],
          },
        },
      },
      pluginControls: {
        pluginsDisabled: true,
        marketplaceDisabled: false,
      },
    });
    const renderedEnabled = buildAntigravityAdminSafetySettings(withServers);
    assert.deepEqual(renderedEnabled.mcpControls.mcpAllowlist, {
      mcpServers: {
        local_servers: [{ id: 'repo-tools', command: 'node', args: ['server.js'] }],
        remote_servers: [{ id: 'docs-mcp', url: 'https://mcp.example.com/mcp' }],
      },
    });
    assert.equal(renderedEnabled.pluginControls.pluginsDisabled, true);
    assert.equal(renderedEnabled.pluginControls.marketplaceDisabled, true);

    const withMcpDisabled = cloneLaptopSafetyPolicy(withServers);
    withMcpDisabled.mcpControls.mcpEnabled = false;
    const renderedDisabled = buildAntigravityAdminSafetySettings(withMcpDisabled);
    assert.equal(renderedDisabled.mcpControls.mcpEnabled, false);
    assert.equal('mcpAllowlist' in renderedDisabled.mcpControls, false);
  });

  it('wires laptopSafetyPolicy into OpsSettingsSchema and UpdateOpsSettingsInputSchema', () => {
    const ops = OpsSettingsSchema.parse({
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
    assert.deepEqual(ops.laptopSafetyPolicy, DEFAULT_LAPTOP_SAFETY_POLICY);

    assert.equal(
      UpdateOpsSettingsInputSchema.parse({ cacheTargetPct: 75 }).laptopSafetyPolicy,
      undefined,
    );
    assert.equal(
      UpdateOpsSettingsInputSchema.parse({ laptopSafetyPolicy: null }).laptopSafetyPolicy,
      null,
    );
    const updated = UpdateOpsSettingsInputSchema.parse({
      laptopSafetyPolicy: { agentControls: { permissionPreset: 'request_review' } },
    });
    assert.equal(updated.laptopSafetyPolicy?.agentControls.permissionPreset, 'request_review');
  });

  it('keeps ScopeTypeSchema to 4 scopes and validates personal usage team options (#93)', () => {
    assert.equal(PROJECT_TEAM_ID_HEADER, 'X-AGY-Team-Id');
    assert.equal(ScopeTypeSchema.safeParse('team').success, true);
    assert.equal(ScopeTypeSchema.safeParse('project').success, false);
    assert.equal(ScopeTypeSchema.safeParse('repo').success, false);

    assert.equal(ProjectTeamIdSchema.parse('team-payments-rewrite'), 'team-payments-rewrite');
    assert.equal(ProjectTeamIdSchema.parse('team:alpha_1.2'), 'team:alpha_1.2');
    assert.equal(ProjectTeamIdSchema.safeParse('').success, false);
    assert.equal(ProjectTeamIdSchema.safeParse('team with space').success, false);
    assert.equal(ProjectTeamIdSchema.safeParse('a'.repeat(65)).success, false);

    const option: PersonalUsageTeamOption = PersonalUsageTeamOptionSchema.parse({
      teamId: 'team-payments-rewrite',
      teamName: 'Payments Rewrite',
      buId: 'bu-core',
      buName: 'Core Platform',
      isPrimary: false,
      monthlyLimitUsd: 20_000,
      monthlySpentUsd: 4_250.5,
      monthlyUncapped: false,
      utilizationPct: 21.25,
      expiresAt: '2027-06-30',
      redacted: false,
    });
    assert.equal(option.teamId, 'team-payments-rewrite');

    const brokerPick: Pick<
      BrokerPersonalUsageResponse,
      'selectedTeamId' | 'selectedTeamName' | 'availableTeams'
    > = {
      selectedTeamId: option.teamId,
      selectedTeamName: option.teamName,
      availableTeams: [option],
    };
    const portalPick: Pick<
      PortalMeResponse,
      'selectedTeamId' | 'selectedTeamName' | 'availableTeams'
    > = {
      selectedTeamId: option.teamId,
      selectedTeamName: option.teamName,
      availableTeams: [option],
    };
    assert.equal(brokerPick.availableTeams?.length, 1);
    assert.equal(portalPick.availableTeams?.length, 1);
  });
});
