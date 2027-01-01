import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  type OpsCapabilities,
  type OpsSettings,
  type SetupManifestResponse,
} from '@agy/shared';
import { ApiError } from '../api/client';
import { DeviceApprovalCard, mapApprovalErrorMessage } from '../components/DeviceApprovalCard';
import { ConnectLaptopCard } from '../components/me/connect/ConnectLaptopCard';
import type { LaptopConnection } from '../components/me/connect/connection';
import { makeMyFormat } from '../components/me/format';
import {
  SettingsWorkstationsView,
  evaluateWorkstationPosture,
} from '../components/settings/SettingsWorkstationsView';
import { StaticKeysCard } from '../components/settings/StaticKeysCard';
import { SettingsProvider } from '../components/settings/settingsStore';
import { ThemeProvider } from '../components/ThemeProvider';
import { ToastProvider } from '../components/ToastProvider';
import { EN_COPY } from '../i18n/copy.en';
import { TH_COPY } from '../i18n/copy.th';
import { RouterProvider } from '../router';
import { PAGES, allowedViews } from '../routes';
import { SessionContext, type Session } from '../session';

const EN_FMT = makeMyFormat('en', 'UTC');
const TH_FMT = makeMyFormat('th', 'Asia/Bangkok');

const originalWindow = (globalThis as { window?: unknown }).window;

function stubBrowserLocation(pathname: string, search = '') {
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

function makeManifest(overrides: Partial<SetupManifestResponse> = {}): SetupManifestResponse {
  return {
    generatedAt: '2026-12-26T18:00:00.000Z',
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
    extensionBuildHash: '9f8e7d6c5b4a3210fedcba9876543210',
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
    updatedAt: '2026-12-26T18:00:00.000Z',
    ...overrides,
  };
}

function makeSession(capOverrides: Partial<OpsCapabilities> = {}): Session {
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
      email: 'admin@acme.example',
      user: null,
      canSelfEnroll: false,
      defaultTeamId: null,
      onboardingCompleted: true,
    },
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role: 'org_admin',
    can: getRoleCapabilities('org_admin'),
    access: {
      role: 'org_admin',
      canTestModels: true,
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: capabilities.allowPhase1StaticKeys === true,
      activePhase1KeyCount: capabilities.activePhase1KeyCount ?? 0,
    },
    userId: 'user-admin',
    email: 'admin@acme.example',
    teamId: 'team-platform',
    buId: 'bu-eng',
    tree: null,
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

function renderWithSettings(
  element: React.ReactElement,
  settings: OpsSettings,
  capOverrides: Partial<OpsCapabilities> = {},
): string {
  const store = {
    owner: 'user-admin',
    settings,
    drafts: {},
    open: [],
    canEdit: true,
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
          { value: makeSession(capOverrides) },
          createElement(SettingsProvider, { store, children: element }),
        ),
      ),
    ),
  );
}

describe('Extension-Only Web Console UI, Zero Static Keys & Anti-Phishing Approval', () => {
  it('renders /connect as single Extension setup with Host-pinned, Auto-updates, version tag, NO tab bar, and NO LegacyKeysCard', () => {
    const connection: LaptopConnection = {
      gatewayUrl: 'https://gateway.acme.corp',
      controlPlaneUrl: 'https://portal.acme.corp',
      brokerUrl: 'https://portal.acme.corp/api/v1/broker',
      setupUrl: 'https://portal.acme.corp/api/v1/setup',
      cloudIdeUrl: '',
      marketplaceUrl: '',
      checksumsUrl: 'https://portal.acme.corp/api/v1/setup/checksums.txt',
      extensionVersion: '1.2.0',
      extensionBuildHash: '9f8e7d6c5b4a',
      minClientVersion: '1.2.0',
      vsixSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      autoUpdateSupported: true,
      artifacts: makeManifest().artifacts,
      channels: ['ide_extension'],
      primaryChannel: 'ide_extension',
    };

    const html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection,
          activeDevices: 0,
          devices: [],
          allowed: true,
          expandNonce: 1,
          copy: EN_COPY,
          format: EN_FMT,
        }),
      ),
    );

    expect(html).toContain('portal-channel-panel-ide_extension');
    expect(html).toContain('Host-pinned for portal.acme.corp');
    expect(html).toContain('Auto-updates in IDE');
    expect(html).toContain('portal-vsix-version-tag');
    expect(html).toContain('v1.2.0');
    expect(html).toContain('SHA-256: aaaaaaaaaaaaaaaa…');
    expect(html).toContain('portal-step3-integrated-terminal-note');
    expect(html).toContain('no separate CLI installer needed');

    // No multi-channel tabs, no desktop/browser/shell panels, no standalone CLI revert/usage commands
    expect(html).not.toContain('portal-connect-channel-tabs');
    expect(html).not.toContain('portal-channel-tab-desktop_installer');
    expect(html).not.toContain('agy-connect usage');
    expect(html).not.toContain('agy-connect revert --yes');

    const connectPageSrc = readFileSync(
      resolve(import.meta.dirname, '../pages/ConnectToolsPage.tsx'),
      'utf8',
    );
    expect(connectPageSrc).not.toContain('LegacyKeysCard');
    expect(connectPageSrc).toContain('ConnectLaptopCard');
    expect(connectPageSrc).toContain('MyDevicesCard');

    const thHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(ConnectLaptopCard, {
          connection,
          activeDevices: 0,
          devices: [],
          allowed: true,
          expandNonce: 1,
          copy: TH_COPY,
          format: TH_FMT,
        }),
      ),
    );
    expect(thHtml).toContain('ล็อกโฮสต์สำหรับ portal.acme.corp');
    expect(thHtml).toContain('อัปเดตอัตโนมัติใน IDE');
    expect(thHtml).toContain('portal-step3-integrated-terminal-note');
  });

  it('renders unified Settings -> Workstations & extension with posture checks, Enforce hardened posture, and extension_only MDM', () => {
    stubBrowserLocation('/settings/workstations');
    expect(PAGES.settings.views.find((v) => v.id === 'workstations')?.label).toBe('Workstations & extension');
    expect(allowedViews('access', { role: 'org_admin', canTestModels: true }).map((v) => v.id)).toEqual([
      'sources',
      'roles',
      'devices',
      'automation',
      'reviews',
    ]);
    expect(
      allowedViews('access', { role: 'org_admin', canTestModels: true, allowPhase1StaticKeys: true }).map((v) => v.id),
    ).toEqual(['sources', 'roles', 'devices', 'automation', 'reviews']);

    const manifest = makeManifest();

    // 1. Hardened state: 6/6 checks passed, no Enforce button needed
    const hardenedSettings = makeSettings();
    const hardenedEval = evaluateWorkstationPosture(hardenedSettings, manifest);
    expect(hardenedEval.passedCount).toBe(6);
    expect(hardenedEval.needsHardening).toBe(false);

    const hardenedHtml = renderWithSettings(
      createElement(SettingsWorkstationsView, { initialManifest: manifest }),
      hardenedSettings,
    );
    expect(hardenedHtml).toContain('dist-card-ide-extension');
    expect(hardenedHtml).toContain('AI Enterprise Gateway Extension (.vsix)');
    expect(hardenedHtml).toContain('v1.2.0');
    expect(hardenedHtml).toContain('Build 9f8e7d6c5b');
    expect(hardenedHtml).toContain('Host-pinned &amp; verified');
    expect(hardenedHtml).toContain('In-IDE auto-updates: On');
    expect(hardenedHtml).toContain('btn-distribution-preview-user-setup');
    expect(hardenedHtml).toContain('dist-card-security-posture');
    expect(hardenedHtml).toContain('Workstation Security Posture');
    expect(hardenedHtml).toContain('6 of 6');
    expect(hardenedHtml).not.toContain('btn-enforce-hardened-posture');

    // MDM fleet rollout defaults to extension_only with optional extension_and_agent and zero GCP project field
    expect(hardenedHtml).toContain('dist-card-mdm-kits');
    expect(hardenedHtml).toContain('IT Fleet Rollout (MDM)');
    expect(hardenedHtml).toContain('data-testid="mdm-bundle-mode"');
    expect(hardenedHtml).toContain('macOS · Jamf Pro');
    expect(hardenedHtml).toContain('Windows · Microsoft Intune');
    expect(hardenedHtml).toContain('Linux · Ansible');
    expect(hardenedHtml).toContain('Preview managed policy JSON');
    expect(hardenedHtml).not.toContain('mdm-kit-mode');
    expect(hardenedHtml).not.toContain('mdm-kit-gcp-project');

    // Removed redundant legacy cards
    expect(hardenedHtml).not.toContain('dist-card-desktop-installer');
    expect(hardenedHtml).not.toContain('dist-card-browser-workspace');
    expect(hardenedHtml).not.toContain('dist-card-pipe-to-shell');
    expect(hardenedHtml).not.toContain('primary-distribution-channel-selector');

    // Verify ManagedKitsCard supports extension_only (default) and extension_and_agent, never direct_paygo
    const mdmSrc = readFileSync(
      resolve(import.meta.dirname, '../components/settings/ManagedKitsCard.tsx'),
      'utf8',
    );
    expect(mdmSrc).toContain("useState<RolloutKitMode>('extension_only')");
    expect(mdmSrc).toContain("'extension_and_agent'");
    expect(mdmSrc).not.toContain('direct_paygo');

    // 2. Legacy state: shows Enforce hardened posture button
    const legacySettings = makeSettings({
      allowPhase1StaticKeys: true,
      distDesktopInstallerEnabled: true,
      allowPipeToShellInstallers: true,
      brokerRefreshTokenTtlDays: 30,
    });
    const legacyEval = evaluateWorkstationPosture(legacySettings, manifest);
    expect(legacyEval.needsHardening).toBe(true);
    expect(legacyEval.passedCount).toBeLessThan(6);

    const legacyHtml = renderWithSettings(
      createElement(SettingsWorkstationsView, { initialManifest: manifest }),
      legacySettings,
    );
    expect(legacyHtml).toContain('btn-enforce-hardened-posture');
    expect(legacyHtml).toContain('Enforce hardened posture');
  });

  it('prevents re-enabling static keys in StaticKeysCard and renders Refresh token lifetime on SettingsWorkstationsView', () => {
    stubBrowserLocation('/settings/workstations');
    // Hardened state: green Zero static API keys badge, zero toggle
    const zeroHtml = renderWithSettings(
      createElement(StaticKeysCard),
      makeSettings({ allowPhase1StaticKeys: false }),
      { allowPhase1StaticKeys: false, activePhase1KeyCount: 0 },
    );
    expect(zeroHtml).toContain('Zero static API keys');
    expect(zeroHtml).toContain('static-keys-zero-badge');
    expect(zeroHtml).not.toContain('ops-allow-phase1-toggle');
    expect(zeroHtml).not.toContain('btn-revoke-phase1-keys');

    // Upgraded legacy state: red warning card with single Revoke all & disable permanently button
    const activeLegacyHtml = renderWithSettings(
      createElement(StaticKeysCard),
      makeSettings({ allowPhase1StaticKeys: true }),
      { allowPhase1StaticKeys: true, activePhase1KeyCount: 3 },
    );
    expect(activeLegacyHtml).toContain('Legacy static keys');
    expect(activeLegacyHtml).toContain('Action needed');
    expect(activeLegacyHtml).toContain('btn-revoke-phase1-keys');
    expect(activeLegacyHtml).toContain('Revoke all &amp; disable permanently');
    expect(activeLegacyHtml).not.toContain('ops-allow-phase1-toggle');

    // SettingsWorkstationsView renders Refresh token lifetime alongside Access token lifetime, without profile switcher
    const wsHtml = renderWithSettings(
      createElement(SettingsWorkstationsView),
      makeSettings({ brokerAccessTokenTtlSeconds: 900, brokerRefreshTokenTtlDays: 14 }),
    );
    expect(wsHtml).toContain('Access token lifetime');
    expect(wsHtml).toContain('15 minutes');
    expect(wsHtml).toContain('Refresh token lifetime');
    expect(wsHtml).toContain('ops-broker-refresh-ttl-card');
    expect(wsHtml).toContain('14 days');
    expect(wsHtml).not.toContain('deployment-profile-selector');
    expect(wsHtml).not.toContain('profile-mode-government_citizen');
  });

  it('renders anti-phishing IP mismatch alert above the code input and maps ENROLLMENT_LOCKED in EN & TH', () => {
    const mismatchHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(DeviceApprovalCard, {
            initialEnrollmentId: 'enr-phish-1',
            initialPendingMeta: {
              enrollmentId: 'enr-phish-1',
              deviceName: 'Unknown Laptop',
              os: 'macos',
              arch: 'arm64',
              clientVersion: '1.2.0',
              requestIpPrefix: '203.0.113.x',
              approverIpPrefix: '198.51.100.x',
              ipPrefixMismatch: true,
              createdAt: '2026-12-26T18:00:00.000Z',
              expiresAt: '2026-12-26T18:10:00.000Z',
            },
            userEmail: 'dev@acme.example',
            userDisplayName: 'Alex Rivera',
            onDone: () => {},
          }),
        ),
      ),
    );

    expect(mismatchHtml).toContain('data-testid="device-approval-ip-mismatch"');
    expect(mismatchHtml).toContain('203.0.113.x');
    expect(mismatchHtml).toContain('198.51.100.x');
    expect(mismatchHtml.indexOf('device-approval-ip-mismatch')).toBeLessThan(
      mismatchHtml.indexOf('device-approval-code'),
    );

    const sameNetworkHtml = renderToStaticMarkup(
      createElement(
        ThemeProvider,
        null,
        createElement(
          ToastProvider,
          null,
          createElement(DeviceApprovalCard, {
            initialEnrollmentId: 'enr-ok-1',
            initialPendingMeta: {
              enrollmentId: 'enr-ok-1',
              deviceName: 'Work MacBook',
              os: 'macos',
              arch: 'arm64',
              clientVersion: '1.2.0',
              requestIpPrefix: '198.51.100.x',
              approverIpPrefix: '198.51.100.x',
              ipPrefixMismatch: false,
              createdAt: '2026-12-26T18:00:00.000Z',
              expiresAt: '2026-12-26T18:10:00.000Z',
            },
            userEmail: 'dev@acme.example',
            onDone: () => {},
          }),
        ),
      ),
    );
    expect(sameNetworkHtml).not.toContain('device-approval-ip-mismatch');

    const lockedErr = new ApiError('Enrollment locked', 410, 'ENROLLMENT_LOCKED');
    expect(mapApprovalErrorMessage(lockedErr, EN_COPY.deviceApproval)).toContain('5 wrong code attempts');
    expect(mapApprovalErrorMessage(lockedErr, TH_COPY.deviceApproval)).toContain('5 ครั้ง');
  });
});
