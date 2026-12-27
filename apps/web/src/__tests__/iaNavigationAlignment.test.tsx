import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type BudgetPolicy,
  type BusinessUnitNode,
  type HierarchyTreeResponse,
  type OpsCapabilities,
  type OpsSettings,
  type OrgNode,
  type SetupManifestResponse,
  type TeamNode,
  type UserRole,
} from '@agy/shared';

vi.mock('../components/SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    children,
  }: {
    open: boolean;
    children?: ReactNode;
  }) => (open ? createElement('div', { 'data-testid': 'mock-drawer' }, children) : null),
}));

import { SettingsWorkstationsView } from '../components/settings/SettingsWorkstationsView';
import { SettingsProvider } from '../components/settings/settingsStore';
import { ToastProvider } from '../components/ToastProvider';
import { BudgetsPage } from '../pages/BudgetsPage';
import { ChargebackPage } from '../pages/ChargebackPage';
import { GuardrailsPage } from '../pages/GuardrailsPage';
import { OrganizationPage } from '../pages/OrganizationPage';
import { PeoplePage } from '../pages/PeoplePage';
import { RouterProvider } from '../router';
import { PAGES, allowedViews } from '../routes';
import { SessionContext, type Session } from '../session';

const originalWindow = (globalThis as { window?: unknown }).window;

function stubLocation(pathname: string, search = '') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://portal.acme.corp' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      scrollTo: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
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

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'org',
    scopeId: 'org-acme',
    monthlyUsdLimit: 25000,
    monthlyUncapped: false,
    dailyUsdLimit: null,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    updatedBy: 'admin@acme.example',
    updatedAt: '2026-12-27T05:00:00Z',
    ...overrides,
  };
}

function makeMetrics(spend: number, limit: number, policy: BudgetPolicy) {
  return {
    policy,
    monthlySpendUsd: spend,
    monthlySpendMicroUsd: Math.round(spend * 1_000_000),
    inflightUsd: 0,
    baseLimitUsd: limit,
    activeTopupUsd: 0,
    effectiveLimitUsd: limit,
    topupExpiresAt: null,
    dailySpendUsd: 0,
    dailyLimitUsd: policy.dailyUsdLimit,
    utilizationPct: limit > 0 ? (100 * spend) / limit : 0,
    dailyUtilizationPct: null,
    status: 'healthy' as const,
    requestCount: 40,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeTree(): HierarchyTreeResponse {
  const tm1Policy = makePolicy({ scopeType: 'team', scopeId: 'tm-core', monthlyUsdLimit: 5000 });
  const tm1: TeamNode = {
    teamId: 'tm-core',
    buId: 'bu-eng',
    orgId: 'org-acme',
    name: 'Core Platform',
    managerEmail: 'mgr@acme.example',
    litellmTeamId: null,
    expiresAt: null,
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T05:00:00Z',
    userCount: 12,
    users: [],
    ...makeMetrics(1200, 5000, tm1Policy),
  };
  const bu1Policy = makePolicy({ scopeType: 'bu', scopeId: 'bu-eng', monthlyUsdLimit: 12000 });
  const bu1: BusinessUnitNode = {
    buId: 'bu-eng',
    orgId: 'org-acme',
    name: 'Engineering',
    costCenter: 'CC-ENG',
    buAdminEmail: 'eng-admin@acme.example',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T05:00:00Z',
    teamCount: 1,
    userCount: 12,
    teams: [tm1],
    ...makeMetrics(2400, 12000, bu1Policy),
  };
  const orgPolicy = makePolicy({ scopeType: 'org', scopeId: 'org-acme', monthlyUsdLimit: 25000 });
  const org: OrgNode = {
    orgId: 'org-acme',
    name: 'Acme Enterprise',
    costCenter: 'CC-CORP',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T05:00:00Z',
    buCount: 1,
    teamCount: 1,
    userCount: 12,
    businessUnits: [bu1],
    ...makeMetrics(2400, 25000, orgPolicy),
  };
  return {
    billingMonth: '2026-12',
    generatedAt: '2026-12-27T05:00:00Z',
    organizations: [org],
    totals: {
      totalUsers: 12,
      activeUsers: 11,
      suspendedUsers: 1,
      offboardedUsers: 0,
      healthyCount: 11,
      alertCount: 0,
      downgradedCount: 0,
      blockedCount: 0,
    },
  };
}

function makeSession(role: UserRole = 'org_admin'): Session {
  const can = getRoleCapabilities(role);
  const capabilities = {
    authMode: 'oidc_sso',
    seedMode: 'demo',
    enableGatewaySimulator: true,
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
    billingCycleStartDay: 1,
    displayCurrency: 'USD',
    exchangeRateToUsd: 1,
    extensionPublisherId: 'antigravity-gateway.agy-connect',
  } as unknown as OpsCapabilities;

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
    can,
    access: {
      role,
      canTestModels: true,
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'tm-core',
    buId: 'bu-eng',
    tree: makeTree(),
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

function renderPage(node: ReactElement, pathname: string, role: UserRole = 'org_admin'): string {
  stubLocation(pathname);
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(SessionContext.Provider, { value: makeSession(role) }, node),
      ),
    ),
  );
}

describe('IA Navigation & Page Alignment integration checks', () => {
  it('OrganizationPage (Units & teams) renders structure charts and clean Org/BU/Team cards without budget pools or Add person', () => {
    const html = renderPage(createElement(OrganizationPage), '/organization', 'org_admin');

    expect(html).toContain('data-testid="organization-page"');
    expect(html).toContain('Units &amp; teams');
    expect(html).toContain('Headcount by business unit');
    expect(html).toContain('Structure coverage');
    expect(html).toContain('Acme Enterprise');
    expect(html).toContain('Engineering');
    expect(html).toContain('CC-ENG');
    expect(html).toContain('View budget');
    expect(html).toContain('View in People');
    expect(html).not.toContain('Add person');
    expect(html).not.toContain('Pool:');
    expect(html).not.toContain('Monthly cap');
  });

  it('PeoplePage renders PeopleDirectoryCharts, defaults to Name (A-Z), and uses Edit (not Edit cap)', () => {
    const html = renderPage(createElement(PeoplePage), '/people', 'org_admin');

    expect(html).toContain('data-testid="people-page"');
    expect(html).toContain('Directory status');
    expect(html).toContain('People by business unit');
    expect(html).toContain('Roles &amp; sign-in sources');
    expect(html).toContain('Name (A–Z)');
    expect(html).not.toContain('Users near limit');
    expect(html).not.toContain('Monthly spend distribution');
    expect(html).not.toContain('Edit cap');
    expect(html).not.toContain('Highest spend');
  });

  it('BudgetsPage renders all 4 tabs without Org CRUD buttons', () => {
    const html = renderPage(createElement(BudgetsPage), '/budgets', 'org_admin');

    expect(html).toContain('data-testid="budgets-page"');
    expect(html).toContain('Pools &amp; allowances');
    expect(html).toContain('User caps');
    expect(html).toContain('Policies &amp; thresholds');
    expect(html).toContain('Top-up requests');
    expect(html).toContain('Bulk edit user caps');
    expect(html).toContain('Manage structure');
    expect(html).not.toContain('Add business unit');
    expect(html).not.toContain('Add team');
    expect(html).not.toContain('Add person');
  });

  it('GuardrailsPage renders all 3 tabs for org_admin and grants security_auditor Prompt protection + Policy simulator', () => {
    const adminHtml = renderPage(createElement(GuardrailsPage), '/guardrails', 'org_admin');
    expect(adminHtml).toContain('data-testid="guardrails-page"');
    expect(adminHtml).toContain('Prompt protection');
    expect(adminHtml).toContain('Tools &amp; rate limits');
    expect(adminHtml).toContain('Policy simulator');

    const auditorViews = allowedViews('guardrails', {
      role: 'security_auditor',
      canTestModels: true,
    }).map((v) => v.id);
    expect(auditorViews).toEqual(['protection', 'simulator']);

    const auditorHtml = renderPage(createElement(GuardrailsPage), '/guardrails', 'security_auditor');
    expect(auditorHtml).toContain('Prompt protection');
    expect(auditorHtml).toContain('Policy simulator');
    expect(auditorHtml).not.toContain('Tools &amp; rate limits');
    expect(auditorHtml).toContain('Open Policy simulator');
  });

  it('ChargebackPage renders 3 clean tabs (Monthly close, Contracts & commitments, History & digests)', () => {
    const html = renderPage(createElement(ChargebackPage), '/chargeback', 'org_admin');

    expect(html).toContain('data-testid="chargeback-page"');
    expect(html).toContain('Monthly close');
    expect(html).toContain('Contracts &amp; commitments');
    expect(html).toContain('History &amp; digests');
    expect(PAGES.chargeback.views.map((v) => v.label)).toEqual([
      'Monthly close',
      'Contracts & commitments',
      'History & digests',
    ]);
  });

  it('SettingsWorkstationsView renders unified Workstations & extension with strictly one minClientVersion input', () => {
    expect(PAGES.settings.views.find((v) => v.id === 'workstations')?.label).toBe(
      'Workstations & extension',
    );
    expect(PAGES.settings.views.some((v) => v.id === 'distribution')).toBe(false);

    const settings: OpsSettings = {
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
    };
    const manifest: SetupManifestResponse = {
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
      extensionBuildHash: '9f8e7d6c5b4a',
      minClientVersion: '1.2.0',
      vsixSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      autoUpdateSupported: true,
      artifacts: [],
    };

    const editingStore = {
      owner: 'usr-org_admin',
      settings,
      drafts: {},
      open: ['ide_extension'],
      canEdit: true,
      setDraft: () => {},
      setOpen: () => {},
      save: async () => settings,
      reload: async () => {},
    };

    const html = renderPage(
      createElement(SettingsProvider, {
        store: editingStore,
        children: createElement(SettingsWorkstationsView, { initialManifest: manifest }),
      }),
      '/settings/workstations',
      'org_admin',
    );

    expect(html).toContain('data-testid="workstation-access-unified-form"');
    expect(html).toContain('data-testid="dist-card-security-posture"');
    expect(html).toContain('data-testid="dist-card-ide-extension"');
    expect(html).toContain('data-testid="gateway-zero-exposure-broker-card"');
    expect(html).toContain('data-testid="ops-ext-min-client-version"');

    const minVersionInputMatches = html.match(/min-client-version/g) ?? [];
    expect(minVersionInputMatches.length).toBeGreaterThanOrEqual(1);
    const source = readFileSync(
      resolve(import.meta.dirname, '../components/settings/SettingsWorkstationsView.tsx'),
      'utf8',
    );
    const minClientVersionInputs = source.match(/<input[^>]*min-client-version/g) ?? [];
    expect(minClientVersionInputs).toHaveLength(1);
  });
});
