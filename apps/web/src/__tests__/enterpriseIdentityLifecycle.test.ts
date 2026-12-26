import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  type AccessSummary,
  type IdpSourceConfig,
  type IdpStatusSummary,
  type OpsCapabilities,
} from '@agy/shared';
import {
  DeviceOnboardingCard,
  formatPrimaryChannelLabel,
} from '../components/access/AccessDevicesView';
import { SignInPath } from '../components/access/SignInPath';
import { SystemsCard } from '../components/access/SummaryCards';
import {
  buildFallbackAuthPostureReadiness,
  buildInteractiveSsoTestUrl,
  parseSsoTestQuery,
  resolvePostureStage,
  resolveSourceAdminSsoVerification,
  stripSsoTestQueryParams,
} from '../components/access/signInData';
import { resolvePreconfiguredHost } from '../components/settings/SettingsDistributionView';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';
import {
  connectionOf,
  EMPTY_FORM,
  formOfSource,
  getProviderCompatibility,
  isOktaSourceLike,
  policyOf,
  resolveNewWizardSourceDefaults,
} from '../components/identity/wizard/wizardData';
import {
  isLocalAuthEnabledFromCapabilities,
  resolveDefaultUserIdpProvider,
} from '../components/budgets/entity/useEntityForm';
import { setupSteps } from '../components/home/SetupCard';
import { getIdpIncompatibilityReason } from '../components/setup/types';

function makeSource(overrides: Partial<IdpSourceConfig> = {}): IdpSourceConfig {
  return {
    sourceId: 'src-1',
    name: 'Local accounts',
    provider: 'standalone_local',
    enabled: true,
    isPrimary: true,
    priority: 10,
    allowedDomains: [],
    entraTenantId: '',
    entraClientId: '',
    entraIssuerUrl: '',
    gcpClientId: '',
    gcpDomain: '',
    gcpCustomerId: '',
    oidcIssuerUrl: '',
    oidcClientId: '',
    oidcGroupsClaim: 'groups',
    oidcScopes: 'openid email profile',
    oidcAcrValues: '',
    oidcCitizenIdClaim: '',
    allowLocalSelfRegistration: false,
    unmappedUserPolicy: 'deny',
    roleManagementMode: 'platform_managed',
    defaultTeamId: 'team-1',
    syncIntervalMinutes: 15,
    autoOffboardEnabled: true,
    lastLiveTestAt: null,
    lastLiveTestStatus: null,
    lastLiveTestSummary: null,
    lastSyncAt: null,
    lastSyncMode: null,
    lastSyncGroupsDiscovered: null,
    lastOffboardSkippedReason: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<IdpStatusSummary> = {}): IdpStatusSummary {
  return {
    overallStatus: 'local_mode',
    statusHeadline: 'Healthy',
    statusDetail: 'OK',
    remediation: null,
    authMode: 'local_pilot',
    deploymentProfile: 'enterprise',
    activeProvider: 'standalone_local',
    primarySourceId: 'src-1',
    tenantOrDomain: 'Local',
    ssoReady: false,
    adminSsoVerified: false,
    lastVerifiedAdminSsoAt: null,
    lastVerifiedAdminSsoEmail: null,
    bootstrapAdminRetired: false,
    localAuthEnabled: true,
    autoRedirectSso: false,
    oidcRedirectUri: 'https://console.example.com/api/v1/auth/oidc/callback',
    controlPlaneServiceAccountEmail: null,
    sources: [],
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
      activeUsersCount: 1,
      offboardedUsersCount: 0,
      multiSourceUsersCount: 0,
      identityConflictCount: 0,
      autoOffboardEnabled: true,
      syncIntervalMinutes: 15,
      lastOffboardSkippedReason: null,
    },
    lastLiveTest: { testedAt: null, status: null, summary: null },
    partnerFederation: { totalCount: 0, enabledCount: 0 },
    ...overrides,
  };
}

function makeCapabilities(overrides: Partial<OpsCapabilities> = {}): OpsCapabilities {
  return {
    authMode: 'local_pilot',
    authPosture: 'platform_only',
    localAuthEnabled: true,
    autoRedirectSso: false,
    allowBootstrapRecovery: false,
    activeIdpProvider: 'standalone_local',
    deploymentProfile: 'enterprise',
    onboardingCompleted: true,
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: false,
    oidcSsoReady: false,
    oidcProviderLabel: 'Local accounts',
    enabledOidcSources: [],
    enabledSsoSources: [],
    unmappedUserPolicy: 'deny',
    roleManagementMode: 'platform_managed',
    allowPhase1StaticKeys: false,
    liveGatewayConnected: true,
    enableGatewaySimulator: false,
    mtlsEnabled: false,
    iapProtected: false,
    emailTransport: 'none',
    ...overrides,
  } as OpsCapabilities;
}

describe('Interactive SSO test URLs, query parsing, and posture helpers', () => {
  it('builds OIDC and SAML interactive test URLs with mode=test and returnTo=/access', () => {
    const oidcUrl = buildInteractiveSsoTestUrl({ sourceId: 'src-okta', provider: 'generic_oidc' });
    expect(oidcUrl).toBe('/api/v1/auth/oidc/start?sourceId=src-okta&returnTo=%2Faccess&mode=test');

    const samlUrl = buildInteractiveSsoTestUrl({ sourceId: 'src-saml', provider: 'saml_sso' });
    expect(samlUrl).toBe('/api/v1/auth/saml/start?sourceId=src-saml&returnTo=%2Faccess&mode=test');
  });

  it('parses pass/fail sso_test query parameters and strips them cleanly', () => {
    expect(
      parseSsoTestQuery('?sso_test=pass&sourceId=src-okta&verifiedEmail=admin@corp.example.com'),
    ).toEqual({
      status: 'pass',
      sourceId: 'src-okta',
      verifiedEmail: 'admin@corp.example.com',
      reason: null,
    });

    expect(
      parseSsoTestQuery('?sso_test=fail&source_id=src-saml&reason=saml_signature_invalid'),
    ).toEqual({
      status: 'fail',
      sourceId: 'src-saml',
      verifiedEmail: null,
      reason: 'saml_signature_invalid',
    });

    expect(parseSsoTestQuery('?q=hello')).toBeNull();

    expect(
      stripSsoTestQueryParams(
        '/access',
        '?sso_test=pass&sourceId=src-1&verifiedEmail=a@b.com&q=keep',
      ),
    ).toBe('/access?q=keep');
    expect(stripSsoTestQueryParams('/access', '?sso_test=fail&reason=oops')).toBe('/access');
  });

  it('honors per-source verification invalidation and maps posture stages cleanly', () => {
    const invalidatedPrimary = makeSource({
      sourceId: 'src-entra',
      provider: 'entra_id',
      isPrimary: true,
      lastVerifiedAdminSsoAt: null,
      lastVerifiedAdminSsoEmail: null,
    });
    const status = makeStatus({
      adminSsoVerified: true,
      lastVerifiedAdminSsoAt: '2026-12-20T00:00:00Z',
      lastVerifiedAdminSsoEmail: 'admin@corp.example.com',
    });
    expect(resolveSourceAdminSsoVerification(invalidatedPrimary, undefined, status)).toEqual({
      verifiedAt: null,
      verifiedEmail: null,
    });

    const verifiedSecondary = makeSource({
      sourceId: 'src-saml',
      provider: 'saml_sso',
      isPrimary: false,
      lastVerifiedAdminSsoAt: '2026-12-24T01:00:00Z',
      lastVerifiedAdminSsoEmail: 'secadmin@corp.example.com',
    });
    expect(resolveSourceAdminSsoVerification(verifiedSecondary, undefined, status)).toEqual({
      verifiedAt: '2026-12-24T01:00:00Z',
      verifiedEmail: 'secadmin@corp.example.com',
    });

    expect(resolvePostureStage('platform_only')).toBe(1);
    expect(resolvePostureStage('hybrid')).toBe(2);
    expect(resolvePostureStage('idp_only')).toBe(3);
    expect(resolvePostureStage('iap_enforced')).toBe(3);

    const fallback = buildFallbackAuthPostureReadiness(
      makeStatus({ authPosture: 'hybrid', localAuthEnabled: true }),
      [makeSource(), verifiedSecondary],
      true,
    );
    expect(fallback.currentPosture).toBe('hybrid');
    expect(fallback.canDisableLocalAuth).toBe(true);
    expect(fallback.verifiedAdminSsoSources).toHaveLength(1);
    expect(fallback.breakGlassConfigured).toBe(true);
  });
});

describe('IdpSetupWizard Day-0 graduation, SAML 2.0, Okta, and clientSecretRef', () => {
  it('defaults first external IdP on Day-0 standalone_local to external + primary + priority 10', () => {
    const defaults = resolveNewWizardSourceDefaults({
      authMode: 'local_pilot',
      existingSources: [makeSource({ sourceId: 'src-local', provider: 'standalone_local', isPrimary: true, priority: 10 })],
      defaultTeamId: 'team-platform',
    });
    expect(defaults.provider).toBe('gcp_cloud_identity');
    expect(defaults.isPrimary).toBe(true);
    expect(defaults.priority).toBe('10');
    expect(defaults.roleManagementMode).toBe('platform_managed');
    expect(defaults.defaultTeamId).toBe('team-platform');
  });

  it('defaults second external IdP to Entra ID secondary with higher priority number', () => {
    const defaults = resolveNewWizardSourceDefaults({
      authMode: 'local_pilot',
      existingSources: [
        makeSource({ sourceId: 'src-gcp', provider: 'gcp_cloud_identity', isPrimary: true, priority: 10 }),
      ],
      defaultTeamId: 'team-platform',
    });
    expect(defaults.provider).toBe('entra_id');
    expect(defaults.isPrimary).toBe(false);
    expect(defaults.priority).toBe('20');
  });

  it('serializes SAML 2.0 fields, per-source clientSecretRef, and roleManagementMode cleanly', () => {
    const samlConn = connectionOf({
      ...EMPTY_FORM,
      provider: 'saml_sso',
      samlEntityId: 'https://idp.example.com/entity',
      samlSsoUrl: 'https://idp.example.com/sso',
      samlCertificatePem: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----',
      samlMetadataUrl: 'https://idp.example.com/metadata',
      samlAllowIdpInitiated: true,
    });
    expect(samlConn.samlEntityId).toBe('https://idp.example.com/entity');
    expect(samlConn.samlSsoUrl).toBe('https://idp.example.com/sso');
    expect(samlConn.samlMetadataUrl).toBe('https://idp.example.com/metadata');
    expect(samlConn.samlAllowIdpInitiated).toBe(true);

    const oidcConn = connectionOf({
      ...EMPTY_FORM,
      provider: 'generic_oidc',
      oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
      oidcClientId: '0oa-client',
      clientSecretRef: 'projects/acme/secrets/agy-idp-okta/versions/latest',
    });
    expect(oidcConn.clientSecretRef).toBe('projects/acme/secrets/agy-idp-okta/versions/latest');

    const policy = policyOf({
      ...EMPTY_FORM,
      provider: 'entra_id',
      roleManagementMode: 'platform_managed',
      unmappedUserPolicy: 'deny',
    });
    expect(policy.roleManagementMode).toBe('platform_managed');
    expect(policy.unmappedUserPolicy).toBe('jit_default_team');

    const parsedForm = formOfSource(
      makeSource({
        provider: 'saml_sso',
        samlCertPem: '-----BEGIN CERTIFICATE-----\nALIAS\n-----END CERTIFICATE-----',
        samlMetadataUrl: 'https://idp.example.com/meta',
      }),
      'team-1',
    );
    expect(parsedForm.samlCertificatePem).toContain('ALIAS');
    expect(parsedForm.samlMetadataUrl).toBe('https://idp.example.com/meta');

    expect(
      isOktaSourceLike({
        provider: 'generic_oidc',
        name: 'Corporate Okta',
        oidcIssuerUrl: 'https://acme.okta.com/oauth2/default',
      }),
    ).toBe(true);
  });

  it('enforces provider compatibility for SAML 2.0, IAP, and disabled Platform Auth', () => {
    expect(getProviderCompatibility('local_pilot', 'saml_sso', true).blocked).toBe(false);
    expect(getProviderCompatibility('oidc_sso', 'saml_sso', true).blocked).toBe(false);
    expect(
      getProviderCompatibility('gcp_identity', 'saml_sso', true, { iapProtected: true }).blocked,
    ).toBe(true);
    expect(
      getProviderCompatibility('local_pilot', 'standalone_local', false, { localAuthEnabled: false })
        .blocked,
    ).toBe(true);
  });
});

describe('EntityPerson / People local-auth guards', () => {
  it('hides local auth when disabled and never defaults new users to standalone_local', () => {
    const idpOnlyCaps = makeCapabilities({
      authPosture: 'idp_only',
      localAuthEnabled: false,
      bootstrapAdminRetired: true,
      activeIdpProvider: 'saml_sso',
    });
    expect(isLocalAuthEnabledFromCapabilities(idpOnlyCaps)).toBe(false);
    expect(resolveDefaultUserIdpProvider(idpOnlyCaps, false)).toBe('saml_sso');

    const fallbackSsoCaps = makeCapabilities({
      localAuthEnabled: false,
      activeIdpProvider: 'standalone_local',
      enabledSsoSources: [
        {
          sourceId: 'src-entra',
          name: 'Entra ID',
          provider: 'entra_id',
          protocol: 'oidc',
          isPrimary: true,
          startUrl: '/api/v1/auth/oidc/start?sourceId=src-entra',
        },
      ],
    });
    expect(resolveDefaultUserIdpProvider(fallbackSsoCaps, false)).toBe('entra_id');

    const hybridCaps = makeCapabilities({
      authPosture: 'hybrid',
      localAuthEnabled: true,
      activeIdpProvider: 'standalone_local',
    });
    expect(isLocalAuthEnabledFromCapabilities(hybridCaps)).toBe(true);
    expect(resolveDefaultUserIdpProvider(hybridCaps, true)).toBe('standalone_local');
  });
});

describe('Day-0 SetupCard and Onboarding SAML / Platform Auth UX', () => {
  function makeSession(capOverrides: Partial<OpsCapabilities>, localAuthEnabled = true): Session {
    return {
      capabilities: makeCapabilities(capOverrides),
      whoAmI: { authenticated: true, onboardingCompleted: true } as Session['whoAmI'],
      health: null,
      authMethods: null,
      authMethod: 'password',
      localAuthEnabled,
      role: 'org_admin',
      can: getRoleCapabilities('org_admin'),
      access: { role: 'org_admin', canTestModels: true },
      userId: 'u-admin',
      email: 'admin@example.com',
      teamId: 'team-1',
      buId: 'bu-1',
      tree: null,
      treeError: null,
      reloadTree: async () => {},
      inboxCounts: null,
      refreshInbox: () => {},
      refresh: async () => {},
      setupFinished: true,
      openSetup: () => {},
      restartSetup: async () => {},
    };
  }

  it('presents Day-0 Platform Auth clearly without mislabeling as work accounts', () => {
    const steps = setupSteps(makeSession({ authPosture: 'platform_only', oidcSsoReady: false }), 0);
    const signIn = steps.find((s) => s.id === 'signin');
    expect(signIn).toBeDefined();
    expect(signIn?.title).toBe('Platform sign-in active');
    expect(signIn?.detail).toContain('Google Workspace, Entra ID, Okta, or SAML 2.0');
    expect(signIn?.detail.toLowerCase()).not.toContain('work accounts');
    expect(signIn?.done).toBe(true);
    expect(signIn?.alwaysShowAction).toBe(true);
  });

  it('distinguishes Hybrid vs IdP-Only in SetupCard and supports SAML 2.0 in onboarding', () => {
    const hybridSteps = setupSteps(
      makeSession({
        authPosture: 'hybrid',
        oidcSsoReady: true,
        activeIdpProvider: 'entra_id',
      }),
      10,
    );
    expect(hybridSteps.find((s) => s.id === 'signin')?.detail).toContain('alongside platform sign-in');

    const idpOnlySteps = setupSteps(
      makeSession(
        {
          authPosture: 'idp_only',
          localAuthEnabled: false,
          oidcSsoReady: true,
          activeIdpProvider: 'saml_sso',
        },
        false,
      ),
      10,
    );
    expect(idpOnlySteps.find((s) => s.id === 'signin')?.detail).toContain('work accounts');

    expect(getIdpIncompatibilityReason('local_pilot', 'saml_sso')).toBeNull();
    expect(getIdpIncompatibilityReason('oidc_sso', 'saml_sso')).toBeNull();
    expect(getIdpIncompatibilityReason('gcp_identity', 'saml_sso', { iapProtected: true })).toBeTruthy();
  });
});

describe('Track 4 — Identity & Access (/access/*) and Settings/Installers UX cleanup', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  function stubBrowserLocation(pathname = '/access') {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { pathname, search: '', hash: '', origin: 'https://ai-portal.corp.internal' },
        history: { replaceState: () => {}, pushState: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
        scrollTo: () => {},
      },
    });
  }

  function makeRoleSession(role: Session['role']): Session {
    return {
      capabilities: makeCapabilities(),
      whoAmI: { authenticated: true, onboardingCompleted: true } as Session['whoAmI'],
      health: null,
      authMethods: null,
      authMethod: 'password',
      localAuthEnabled: true,
      role,
      can: getRoleCapabilities(role),
      access: { role, canTestModels: true },
      userId: 'u-1',
      email: 'admin@corp.internal',
      teamId: 'team-1',
      buId: 'bu-1',
      tree: null,
      treeError: null,
      reloadTree: async () => {},
      inboxCounts: null,
      refreshInbox: () => {},
      refresh: async () => {},
      setupFinished: true,
      openSetup: () => {},
      restartSetup: async () => {},
    };
  }

  function makeAccessSummary(deviceCount: number): AccessSummary {
    return {
      roles: [],
      devicesAndKeysVisible: true,
      devicesByOs: deviceCount > 0 ? [{ os: 'macos', count: deviceCount }] : [],
      devicesByVersion: deviceCount > 0 ? [{ version: '1.2.0', count: deviceCount }] : [],
      devicesByLastSeen: deviceCount > 0 ? [{ lastSeen: 'day', count: deviceCount }] : [],
      keysByWeek: [],
      keysWithoutExpiry: 0,
    };
  }

  it('declutters AccessSignInView by removing cross-tab summary cards and anchoring SourcesCard directly below SignInPath', () => {
    const signInSource = readFileSync(
      resolve(import.meta.dirname, '../components/access/AccessSignInView.tsx'),
      'utf8',
    );
    expect(signInSource).not.toContain('ExtraAccessCard');
    expect(signInSource).not.toContain('SystemsCard');
    expect(signInSource).not.toContain('KeyExpiryCard');
    expect(signInSource).toContain('id="idp-sources-section"');

    const pathIndex = signInSource.indexOf('<SignInPath');
    const sourcesIndex = signInSource.indexOf('<SourcesCard');
    expect(pathIndex).toBeGreaterThan(-1);
    expect(sourcesIndex).toBeGreaterThan(pathIndex);
  });

  it('renders interactive stage navigation links in SignInPath with 0-device setup prompt and RBAC gating', () => {
    stubBrowserLocation('/access');
    const adminHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeRoleSession('org_admin') },
          createElement(SignInPath, {
            status: makeStatus(),
            sources: [makeSource()],
            primarySource: makeSource(),
            activeRoleMode: 'platform_managed',
            mappingCount: 0,
            teamCount: 2,
            hasExternalSource: false,
            summary: { data: makeAccessSummary(0), error: null, reload: () => {} },
            syncingId: null,
            canManageIdentity: true,
            onPreview: () => {},
            onSync: () => {},
          }),
        ),
      ),
    );
    expect(adminHtml).toContain('sign-in-path-quick-links');
    expect(adminHtml).toContain('sign-in-path-jump-sources');
    expect(adminHtml).toContain('href="/access/roles"');
    expect(adminHtml).toContain('href="/people"');
    expect(adminHtml).toContain('href="/access/devices"');
    expect(adminHtml).toContain('0 enrolled — set up');

    const auditorHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeRoleSession('security_auditor') },
          createElement(SignInPath, {
            status: makeStatus(),
            sources: [makeSource()],
            primarySource: makeSource(),
            activeRoleMode: 'platform_managed',
            mappingCount: 0,
            teamCount: 2,
            hasExternalSource: false,
            summary: { data: makeAccessSummary(0), error: null, reload: () => {} },
            syncingId: null,
            canManageIdentity: false,
            onPreview: () => {},
            onSync: () => {},
          }),
        ),
      ),
    );
    expect(auditorHtml).not.toContain('sign-in-path-jump-teams');
    expect(auditorHtml).not.toContain('sign-in-path-jump-devices');
  });

  it('renders expanded and compact DeviceOnboardingCard states with channel, posture, and RBAC-gated actions', () => {
    stubBrowserLocation('/access/devices');
    expect(formatPrimaryChannelLabel('ide_extension')).toBe('IDE extension');
    expect(formatPrimaryChannelLabel('desktop_installer')).toBe('IDE extension');

    const emptyHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(DeviceOnboardingCard, {
          empty: true,
          channel: 'ide_extension',
          canSeeInstallers: true,
          copied: false,
          onCopySetupLink: () => {},
        }),
      ),
    );
    expect(emptyHtml).toContain('access-devices-onboarding-card');
    expect(emptyHtml).toContain('IDE extension');
    expect(emptyHtml).toContain('Short-lived device tokens');
    expect(emptyHtml).toContain('Share /connect');
    expect(emptyHtml).toContain('pre-configured .vsix extension');
    expect(emptyHtml).toContain('Connect this device');
    expect(emptyHtml).toContain('Copy user setup link');
    expect(emptyHtml).toContain('Configure extension &amp; MDM');
    expect(emptyHtml).toContain('href="/settings/distribution"');

    const compactNoInstallersHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(DeviceOnboardingCard, {
          empty: false,
          channel: 'ide_extension',
          canSeeInstallers: false,
          copied: false,
          onCopySetupLink: () => {},
        }),
      ),
    );
    expect(compactNoInstallersHtml).toContain('access-devices-onboarding-card');
    expect(compactNoInstallersHtml).toContain('IDE extension');
    expect(compactNoInstallersHtml).toContain('Copy user setup link');
    expect(compactNoInstallersHtml).toContain('btn-devices-onboarding-toggle');
    expect(compactNoInstallersHtml).not.toContain('btn-devices-configure-installers');
  });

  it('links SystemsCard empty state to Connect a device and enriches AccessKeysView empty state', () => {
    stubBrowserLocation('/access/devices');
    const systemsHtml = renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(SystemsCard, {
          summary: { data: makeAccessSummary(0), error: null, reload: () => {} },
        }),
      ),
    );
    expect(systemsHtml).toContain('Connect a device');
    expect(systemsHtml).not.toContain('Download installer');

    const keysSource = readFileSync(
      resolve(import.meta.dirname, '../components/access/AccessKeysView.tsx'),
      'utf8',
    );
    expect(keysSource).toContain('Zero static keys is the recommended secure posture');
    expect(keysSource).toContain('View enrolled devices');
    expect(keysSource).toContain('Workstation auth settings');
  });

  it('resolves non-placeholder pre-configured hosts and exposes preview user setup in SettingsDistributionView', () => {
    expect(resolvePreconfiguredHost('https://ai-portal.corp.internal')).toBe('ai-portal.corp.internal');
    expect(resolvePreconfiguredHost('https://ai-portal.corp.internal:8443/path')).toBe(
      'ai-portal.corp.internal:8443',
    );
    expect(resolvePreconfiguredHost('http://localhost:8080')).toBe('localhost:8080');
    expect(resolvePreconfiguredHost('https://console.example.com')).toBeNull();
    expect(resolvePreconfiguredHost('https://example.org')).toBeNull();
    expect(resolvePreconfiguredHost('https://your-portal.invalid')).toBeNull();
    expect(resolvePreconfiguredHost('')).toBeNull();
    expect(resolvePreconfiguredHost(null)).toBeNull();

    const distSource = readFileSync(
      resolve(import.meta.dirname, '../components/settings/SettingsDistributionView.tsx'),
      'utf8',
    );
    expect(distSource).toContain('Pre-configured for {preconfiguredHost}');
    expect(distSource).toContain('Preview user setup');
    expect(distSource).toContain('btn-distribution-preview-user-setup');
  });
});
