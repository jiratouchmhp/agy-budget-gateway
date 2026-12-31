import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  type IdpStatusSummary,
  type OpsCapabilities,
  type OpsSettings,
  type OutcomeSeries,
  type SetupManifestResponse,
  type UserRole,
} from '@agy/shared';
import type { ExtendedOpsHealthSummaryResponse } from '../../../api/client';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { DeviceOnboardingCard } from '../../access/AccessDevicesView';
import { PERMISSIONS, ROLE_SUMMARIES } from '../../access/roleData';
import { SystemsCard } from '../../access/SummaryCards';
import { SyncRulesCard } from '../../access/SyncRulesCard';
import { ConnectionsCard, KeyWarningsCard } from '../../health/ConnectionCards';
import { RequestPathCard } from '../../health/RequestPathCard';
import { HoursCard, ResultsCard } from '../../health/TrafficCards';
import { PartnerFederationTab } from '../../identity/PartnerFederationTab';
import { SettingsDataView } from '../SettingsDataView';
import { SettingsGeneralView } from '../SettingsGeneralView';
import { SettingsNotificationsView } from '../SettingsNotificationsView';
import {
  SettingsWorkstationsView,
  evaluateWorkstationPosture,
  resolvePreconfiguredHost,
} from '../SettingsWorkstationsView';
import { SettingsProvider } from '../settingsStore';

const originalWindow = (globalThis as { window?: unknown }).window;

function stubLocation(pathname: string, search = '') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://portal.acme.corp' },
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
}

afterEach(() => {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
});

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    modelArmorMode: 'observe_only',
    modelArmorTemplateId: '',
    failClosedOnRedisError: false,
    slackWebhookUrl: null,
    teamsWebhookUrl: null,
    alertEmailRecipients: [],
    defaultResetTimezone: 'UTC',
    gatewayPublicHost: 'https://gateway.acme.corp',
    controlPlaneHost: 'https://portal.acme.corp',
    promptAuditRetentionDays: 30,
    autoDowngradeEnabled: true,
    allowPhase1StaticKeys: false,
    bqBillingExportTable: null,
    deploymentProfile: 'enterprise',
    zeroExposureBrokerEnabled: true,
    brokerAccessTokenTtlSeconds: 900,
    brokerRefreshTokenTtlDays: 14,
    maxDevicesPerUser: 2,
    enforceAntigravityClientOnly: false,
    requireCitizenIdDedup: false,
    distIdeExtensionEnabled: true,
    distDesktopInstallerEnabled: false,
    distMdmKitsEnabled: true,
    distBrowserWorkspaceEnabled: false,
    allowPipeToShellInstallers: false,
    primaryDistributionChannel: 'ide_extension',
    extensionPublisherId: 'antigravity-gateway.agy-connect',
    extensionMarketplaceUrl: null,
    officialDownloadDomain: null,
    hostedCloudIdeUrl: null,
    minClientVersion: '1.2.0',
    updatedAt: '2026-12-27T06:00:00.000Z',
    ...overrides,
  };
}

function makeManifest(overrides: Partial<SetupManifestResponse> = {}): SetupManifestResponse {
  return {
    generatedAt: '2026-12-27T06:00:00.000Z',
    deploymentProfile: 'enterprise',
    primaryDistributionChannel: 'ide_extension',
    channels: {
      ideExtension: true,
      desktopInstaller: false,
      mdmKits: true,
      browserWorkspace: false,
      pipeToShell: false,
    },
    extensionPublisherId: 'antigravity-gateway.agy-connect',
    extensionMarketplaceUrl: null,
    officialDownloadDomain: null,
    hostedCloudIdeUrl: null,
    brokerUrl: 'https://portal.acme.corp/api/v1/broker',
    gatewayUrl: 'https://gateway.acme.corp',
    controlPlaneUrl: 'https://portal.acme.corp',
    checksumsUrl: 'https://portal.acme.corp/api/v1/setup/checksums.txt',
    extensionVersion: '1.2.0',
    extensionBuildHash: '9f8e7d6c5b4a3210',
    minClientVersion: '1.2.0',
    vsixSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    autoUpdateSupported: true,
    artifacts: [
      {
        id: 'extension-vsix',
        kind: 'vsix',
        os: 'all',
        arch: 'universal',
        filename: 'agy-connect.vsix',
        available: true,
        sizeBytes: 52480,
        sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        downloadUrl: 'https://portal.acme.corp/api/v1/setup/extension.vsix',
      },
    ],
    ...overrides,
  };
}

function makeSession(
  role: UserRole = 'org_admin',
  capOverrides: Partial<OpsCapabilities> = {},
): Session {
  const capabilities: OpsCapabilities = {
    authMode: 'oidc_sso',
    seedMode: 'bootstrap',
    enableGatewaySimulator: false,
    liveGatewayConnected: true,
    telemetrySource: 'sql',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'generic_oidc',
    oidcSsoReady: true,
    oidcProviderLabel: 'Acme SSO',
    unmappedUserPolicy: 'deny',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
    modelGardenMaasOnly: true,
    allowPhase1StaticKeys: false,
    activePhase1KeyCount: 0,
    mtlsEnabled: false,
    zeroExposureBrokerEnabled: true,
    distIdeExtensionEnabled: true,
    distDesktopInstallerEnabled: false,
    distMdmKitsEnabled: true,
    distBrowserWorkspaceEnabled: false,
    allowPipeToShellInstallers: false,
    primaryDistributionChannel: 'ide_extension',
    extensionPublisherId: 'antigravity-gateway.agy-connect',
    ...capOverrides,
  };
  return {
    capabilities,
    whoAmI: {
      authenticated: true,
      authSource: 'oidc',
      email: `${role}@acme.example`,
      user: null,
      canSelfEnroll: false,
      defaultTeamId: null,
      onboardingCompleted: true,
    },
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can: getRoleCapabilities(role),
    access: {
      role,
      canTestModels: true,
      modelGardenMaasOnly: capabilities.modelGardenMaasOnly !== false,
      allowPhase1StaticKeys: capabilities.allowPhase1StaticKeys === true,
      activePhase1KeyCount: capabilities.activePhase1KeyCount ?? 0,
    },
    userId: `user-${role}`,
    email: `${role}@acme.example`,
    teamId: 'team-platform',
    buId: 'bu-eng',
    tree: {
      billingMonth: '2026-12',
      organizations: [
        {
          orgId: 'org-1',
          name: 'Acme Enterprise',
          policy: {
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            resetTimezone: 'UTC',
          },
          businessUnits: [
            {
              buId: 'bu-eng',
              name: 'Engineering',
              createdAt: '2026-01-01T00:00:00Z',
              policy: { downgradePct: 90, hardStopPct: 100 },
              teams: [
                {
                  teamId: 'team-platform',
                  name: 'Platform',
                  active: true,
                  createdAt: '2026-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      ],
    } as unknown as Session['tree'],
    treeError: null,
    reloadTree: async () => {},
    inboxCounts: null,
    refreshInbox: () => {},
    refresh: async () => {},
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };
}

function renderWithApp(
  element: ReactElement,
  {
    role = 'org_admin',
    settings = makeSettings(),
    canEdit = role === 'org_admin',
    capabilities = {},
  }: {
    role?: UserRole;
    settings?: OpsSettings;
    canEdit?: boolean;
    capabilities?: Partial<OpsCapabilities>;
  } = {},
): string {
  const store = {
    owner: `user-${role}`,
    settings,
    drafts: {},
    open: [],
    canEdit,
    setDraft: () => {},
    setOpen: () => {},
    save: async () => settings,
    reload: async () => {},
  };
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession(role, capabilities) },
          createElement(SettingsProvider, { store, children: element }),
        ),
      ),
    ),
  );
}

function makeHealthSummary(
  overrides: Partial<ExtendedOpsHealthSummaryResponse> = {},
): ExtendedOpsHealthSummaryResponse {
  return {
    generatedAt: '2026-12-27T06:00:00.000Z',
    components: [
      { id: 'postgres', label: 'Database', status: 'healthy', latencyMs: 4, detail: 'ok' },
      { id: 'gateway', label: 'Gateway', status: 'healthy', latencyMs: 12, detail: 'ok' },
    ],
    slo24h: {
      totalRequests: 240,
      successCount: 238,
      downgradeCount: 4,
      budgetBlock429Count: 1,
      policyBlock403Count: 0,
      modelArmorBlock400Count: 0,
      error5xxCount: 1,
      p50LatencyMs: 920,
      p95LatencyMs: 2400,
      p95TtftMs: 480,
      avgBudgetCheckMs: 7,
      avgModelArmorMs: 32,
      authMethodCounts: { phase2_broker: 240 },
    },
    workstationAuth: {
      activeEnrolledDevices: 18,
      activeLoopbackKeys: 18,
      activePhase1Keys: 0,
      allowPhase1StaticKeys: false,
      mtlsEnabled: false,
      expiringWithin7dKeys: 0,
    },
    expiringCredentials: [],
    ...overrides,
  } as ExtendedOpsHealthSummaryResponse;
}

describe('Admin & Setup Wizard IA alignment', () => {
  it('removes SignInPeopleCard, updates SyncRulesCard to 2 columns, moves One grant per person to PartnerFederationTab, and fixes Access links/copy', () => {
    const webSrc = resolve(import.meta.dirname, '../../..');
    expect(existsSync(resolve(webSrc, 'components/access/SignInPeopleCard.tsx'))).toBe(false);

    const signInSrc = readFileSync(resolve(webSrc, 'components/access/AccessSignInView.tsx'), 'utf8');
    expect(signInSrc).not.toContain('SignInPeopleCard');
    expect(signInSrc).toContain('signin-people-callout');
    expect(signInSrc).toContain('User sign-in status &amp; conflicts');

    stubLocation('/access');
    const syncStatus = {
      activeProvider: 'generic_oidc',
      overallStatus: 'healthy',
      sources: [],
      syncIntervalMinutes: 15,
      autoOffboardEnabled: true,
      directorySync: {
        lastSyncAt: '2026-12-27T05:00:00Z',
        syncIntervalMinutes: 15,
        autoOffboardEnabled: true,
        activeUsersCount: 42,
        offboardedUsersCount: 2,
        identityConflictCount: 0,
        lastOffboardSkippedReason: null,
      },
      multiIdpPolicies: {
        accountLinkingPolicy: 'verified_email',
        multiIdpConflictPolicy: 'source_priority',
        crossSourceOffboardPolicy: 'primary_authoritative',
      },
    } as unknown as IdpStatusSummary;

    const syncHtml = renderWithApp(
      createElement(SyncRulesCard, {
        status: syncStatus,
        config: null,
        primarySource: null,
        hasExternalSource: true,
        canManageIdentity: true,
        offboardWarning: null,
        onRefreshAll: async () => {},
        onAddSource: () => {},
        defaultOpen: true,
      }),
    );
    expect(syncHtml).toContain('Directory sync');
    expect(syncHtml).toContain('Multi-provider policies');
    expect(syncHtml).not.toContain('Platform passwords');
    expect(syncHtml).not.toContain('btn-jump-to-auth-posture');

    const partnerHtml = renderWithApp(
      createElement(PartnerFederationTab, {
        partners: [],
        allTeamsFlat: [],
        canManagePartners: true,
        initialRequireCitizenIdDedup: true,
        onRefresh: async () => {},
      }),
    );
    expect(partnerHtml).toContain('partner-citizen-dedup-card');
    expect(partnerHtml).toContain('One grant per person');
    expect(partnerHtml).toContain('toggle-require-citizen-dedup');

    expect(ROLE_SUMMARIES.developer).not.toContain('personal keys');
    expect(PERMISSIONS.map((p) => p.label)).not.toContain('Devices and static keys');
    expect(PERMISSIONS.map((p) => p.label)).not.toContain('Models and provider keys');

    const systemsHtml = renderWithApp(
      createElement(SystemsCard, {
        summary: {
          data: {
            roles: [],
            devicesAndKeysVisible: true,
            devicesByOs: [],
            devicesByVersion: [],
            devicesByLastSeen: [],
            keysByWeek: [],
            keysWithoutExpiry: 0,
          },
          error: null,
          reload: () => {},
        },
      }),
    );
    expect(systemsHtml).toContain('href="/connect?connect=ide"');

    const summarySrc = readFileSync(resolve(webSrc, 'components/access/SummaryCards.tsx'), 'utf8');
    expect(summarySrc).not.toContain('ExtraAccessCard');

    const onboardingHtml = renderWithApp(
      createElement(DeviceOnboardingCard, {
        empty: true,
        channel: 'ide_extension',
        canSeeInstallers: true,
        copied: false,
        onCopySetupLink: () => {},
      }),
    );
    expect(onboardingHtml).toContain('href="/settings/workstations"');
    expect(onboardingHtml).not.toContain('/settings/distribution');
  });

  it('keeps AuditPage to 3 compliance tabs (preserving AuditRequestsView.tsx) and fixes security_auditor SoD on AuditAlertsView', () => {
    const webSrc = resolve(import.meta.dirname, '../../..');
    expect(existsSync(resolve(webSrc, 'components/audit/AuditRequestsView.tsx'))).toBe(true);

    const auditPageSrc = readFileSync(resolve(webSrc, 'pages/AuditPage.tsx'), 'utf8');
    expect(auditPageSrc).not.toContain('AuditRequestsView');
    expect(auditPageSrc).not.toContain("view === 'requests'");

    const auditAlertsSrc = readFileSync(resolve(webSrc, 'components/audit/AuditAlertsView.tsx'), 'utf8');
    expect(auditAlertsSrc).toMatch(
      /const canManageAnomalies =\s*!access\.role \|\| access\.role === 'org_admin' \|\| access\.role === 'bu_admin';/,
    );
    expect(auditAlertsSrc).not.toContain("canManageAnomalies =\n    !access.role || access.role === 'org_admin' || access.role === 'bu_admin' || access.role === 'security_auditor'");
  });

  it('aligns SystemHealthPage cards, Live 24h badges, window-synced outcomes, active-key guards, and MaaS workstation key warnings', () => {
    stubLocation('/health', '?range=7d');
    const webSrc = resolve(import.meta.dirname, '../../..');
    const healthPageSrc = readFileSync(resolve(webSrc, 'pages/SystemHealthPage.tsx'), 'utf8');
    expect(healthPageSrc).not.toContain('RequestTimeCard');
    expect(healthPageSrc).toContain("'outcomes_by_day'");

    const summary = makeHealthSummary({
      workstationAuth: {
        activeEnrolledDevices: 12,
        activeLoopbackKeys: 12,
        activePhase1Keys: 0,
        allowPhase1StaticKeys: false,
        mtlsEnabled: false,
        expiringWithin7dKeys: 2,
      },
      expiringCredentials: [
        {
          credentialId: 'cred-1',
          provider: 'anthropic',
          displayName: 'Anthropic Key',
          expiresAt: '2026-12-30T00:00:00Z',
          daysRemaining: 3,
          expired: false,
        },
      ],
    });

    const pathHtml = renderWithApp(
      createElement(RequestPathCard, {
        summary,
        requests: 240,
        isLocal: false,
        checking: false,
        onRunChecks: () => {},
      }),
    );
    expect(pathHtml).toContain('Live 24h');

    // Static keys retired -> no dangling Active keys link
    const retiredConnHtml = renderWithApp(createElement(ConnectionsCard, { summary, span: 12 }), {
      capabilities: { allowPhase1StaticKeys: false, activePhase1KeyCount: 0 },
    });
    expect(retiredConnHtml).toContain('Live 24h');
    expect(retiredConnHtml).not.toContain('health-active-keys-link');

    // Static keys active -> link appears
    const activeConnHtml = renderWithApp(createElement(ConnectionsCard, { summary, span: 12 }), {
      capabilities: { allowPhase1StaticKeys: false, activePhase1KeyCount: 2 },
    });
    expect(activeConnHtml).toContain('health-active-keys-link');

    // MaaS-only mode hides external provider key warning while still surfacing workstation key expiry
    const maasWarningsHtml = renderWithApp(
      createElement(KeyWarningsCard, { summary, timeZone: 'UTC' }),
      { capabilities: { modelGardenMaasOnly: true, allowPhase1StaticKeys: false, activePhase1KeyCount: 0 } },
    );
    expect(maasWarningsHtml).toContain('2 workstation keys');
    expect(maasWarningsHtml).not.toContain('Anthropic Key');
    expect(maasWarningsHtml).toContain('href="/access/devices"');

    // Daily window formatting in ResultsCard and HoursCard
    const dailySeries: OutcomeSeries = {
      keys: ['2026-12-21', '2026-12-22', '2026-12-23'],
      answered: [80, 120, 95],
      cheaper: [2, 3, 1],
      stopped: [1, 0, 0],
      protected: [0, 0, 0],
      failed: [0, 1, 0],
      other: [0, 0, 0],
      p50Ms: [900, 950, 880],
      p95Ms: [2100, 2300, 2000],
    };
    const resultsHtml = renderWithApp(
      createElement(ResultsCard, {
        results: { answered: 295, cheaper: 6, stopped: 1, protected: 0, failed: 1, other: 0 },
        where: '',
        windowLabel: 'last 7 days',
        windowChip: '7d',
      }),
    );
    expect(resultsHtml).toContain('>7d<');

    const hoursHtml = renderWithApp(
      createElement(HoursCard, {
        hours: dailySeries,
        timeZone: 'UTC',
        where: '',
        granularity: 'day',
        windowTitle: 'Last 7 days',
        windowLabel: 'last 7 days',
        error: null,
        onRetry: () => {},
        canInspect: true,
      }),
    );
    expect(hoursHtml).toContain('Last 7 days');
    expect(hoursHtml).toContain('Requests by day');
  });

  it('merges SettingsWorkstationsView into 4 cards, streamlines SettingsGeneralView, SettingsNotificationsView & SettingsDataView, and enforces SettingsPage RBAC', () => {
    stubLocation('/settings/workstations');
    const webSrc = resolve(import.meta.dirname, '../../..');
    expect(existsSync(resolve(webSrc, 'components/settings/SettingsDistributionView.tsx'))).toBe(false);

    const settingsPageSrc = readFileSync(resolve(webSrc, 'pages/SettingsPage.tsx'), 'utf8');
    expect(settingsPageSrc).not.toContain('SettingsDistributionView');
    expect(settingsPageSrc).not.toContain("view === 'distribution'");
    expect(settingsPageSrc).toContain("can.canManageSettingsAndGuardrails || (!role && capabilities.authMode === 'dev_open')");

    // SettingsGeneralView: 3 purposeful visual blocks (Setup & endpoints, Workspace defaults, Portability)
    const generalHtml = renderWithApp(
      createElement(SettingsGeneralView, { onImported: async () => {} }),
    );
    expect(generalHtml).toContain('Setup readiness &amp; live endpoints');
    expect(generalHtml).toContain('Service URLs');
    expect(generalHtml).toContain('Workspace &amp; FinOps defaults');
    expect(generalHtml).toContain('Time and billing');
    expect(generalHtml).toContain('Currency');
    expect(generalHtml).toContain('Savings goal');
    expect(generalHtml).toContain('btn-save-workspace-defaults');
    expect(generalHtml).toContain('config-inventory-tiles');
    expect(generalHtml).toContain('Export JSON');
    expect(generalHtml).not.toContain('settings-default-budget-card');
    expect(generalHtml).not.toContain('Default budget');
    expect(generalHtml).not.toContain('Usage &amp; audit records');

    // SettingsNotificationsView: Alert triggers at TOP + aligned inline Email/Slack/Teams + email transport guard
    const notifHtml = renderWithApp(createElement(SettingsNotificationsView), {
      capabilities: { emailTransport: 'none' },
    });
    expect(notifHtml).toContain('href="/budgets/policies"');
    expect(notifHtml).toContain('Budget policies');
    expect(notifHtml).not.toContain('href="/guardrails"');
    expect(notifHtml.indexOf('ops-alert-triggers-card')).toBeLessThan(
      notifHtml.indexOf('ops-email-settings'),
    );
    expect(notifHtml).toContain('ops-email-transport-note');
    expect(notifHtml).toMatch(/id="btn-send-test-email"[^>]*disabled/);

    // SettingsWorkstationsView: 4 focused cards (Posture, Extension, Merged Token Broker & Device Policy, MDM)
    const manifest = makeManifest();
    expect(resolvePreconfiguredHost('https://portal.acme.corp')).toBe('portal.acme.corp');
    expect(evaluateWorkstationPosture(makeSettings(), manifest).passedCount).toBe(6);

    const wsHtml = renderWithApp(
      createElement(SettingsWorkstationsView, { initialManifest: manifest }),
    );
    expect(wsHtml).toContain('dist-card-security-posture');
    expect(wsHtml).toContain('dist-card-ide-extension');
    expect(wsHtml).toContain('gateway-zero-exposure-broker-card');
    expect(wsHtml).toContain('Token Broker &amp; Device Policy');
    expect(wsHtml).toContain('Access token lifetime');
    expect(wsHtml).toContain('ops-broker-refresh-ttl-card');
    expect(wsHtml).toContain('Max devices per person');
    expect(wsHtml).toContain('Approved tools only');
    expect(wsHtml).toContain('GitHub Copilot');
    expect(wsHtml).toContain('dist-card-mdm-kits');
    // Cleanly retired static keys -> no redundant standalone static keys card or danger zone
    expect(wsHtml).not.toContain('ops-workstation-auth-policy');
    expect(wsHtml).not.toContain('ops-phase1-danger-zone');
    expect(wsHtml).not.toContain('ops-min-client-version-card');
    expect(wsHtml).not.toContain('One grant per person');
    expect(wsHtml).not.toContain('toggle-require-citizen-dedup');

    // Legacy static keys active -> urgent red remediation bar renders INSIDE SecurityPostureCard
    const legacyWsHtml = renderWithApp(
      createElement(SettingsWorkstationsView, { initialManifest: manifest }),
      {
        settings: makeSettings({ allowPhase1StaticKeys: true }),
        capabilities: { allowPhase1StaticKeys: true, activePhase1KeyCount: 2 },
      },
    );
    expect(legacyWsHtml).toContain('ops-phase1-danger-zone');
    expect(legacyWsHtml).toContain('btn-revoke-phase1-keys');
    expect(legacyWsHtml).toContain('Revoke all &amp; disable permanently');

    // SecurityPostureCard comes first in the top row
    expect(wsHtml.indexOf('dist-card-security-posture')).toBeLessThan(
      wsHtml.indexOf('dist-card-ide-extension'),
    );

    // bu_admin read-only mode can still download BU-scoped MDM kits
    const buAdminWsHtml = renderWithApp(
      createElement(SettingsWorkstationsView, { initialManifest: manifest }),
      { role: 'bu_admin', canEdit: false },
    );
    expect(buAdminWsHtml).toContain('mdm-kit-downloads');
    expect(buAdminWsHtml).toContain('btn-download-mdm-kit-macos');
    expect(buAdminWsHtml).toContain('My business unit');

    // SettingsDataView: 3 balanced cards (Telemetry pipeline w/ Test all & folded retention + Billing w/ Test + Direct)
    const dataHtml = renderWithApp(createElement(SettingsDataView), {
      settings: makeSettings({
        bqBillingExportTable: 'acme-billing.finops.gcp_billing_export_v1',
        bqAgyVertexDirectTable: 'acme-ai.usage.request_response_logging',
      }),
      capabilities: { billingExportConfigured: true, deployedPromptAuditRetentionDays: 30 },
    });
    expect(dataHtml).toContain('ops-telemetry-pipeline-card');
    expect(dataHtml).toContain('btn-test-all-telemetry');
    expect(dataHtml).toContain('ops-deployed-soc-retention');
    expect(dataHtml).toContain('href="/audit"');
    expect(dataHtml).toContain('Audit log → Security findings');
    expect(dataHtml).toContain('ops-billing-export-card');
    expect(dataHtml).toContain('btn-test-billing-export');
    expect(dataHtml).toContain('ops-direct-vertex-card');

    // Setup wizard copy updated
    const unitsSrc = readFileSync(resolve(webSrc, 'components/setup/UnitsAndTeams.tsx'), 'utf8');
    expect(unitsSrc).toContain('Units &amp; teams'.replace('&amp;', '&'));
    expect(unitsSrc).not.toContain('later under Budgets');

    const laptopsSrc = readFileSync(resolve(webSrc, 'components/setup/LaptopsCard.tsx'), 'utf8');
    expect(laptopsSrc).toContain('Settings → Workstations & extension');
    expect(laptopsSrc).not.toContain('Settings → Extension.');

    const billingSrc = readFileSync(resolve(webSrc, 'components/setup/SetupStepBilling.tsx'), 'utf8');
    expect(billingSrc).toContain('Budgets → Policies & thresholds');

    const activateSrc = readFileSync(resolve(webSrc, 'components/setup/SetupStepActivate.tsx'), 'utf8');
    expect(activateSrc).toContain("page: 'guardrails', view: 'simulator'");
  });
});
