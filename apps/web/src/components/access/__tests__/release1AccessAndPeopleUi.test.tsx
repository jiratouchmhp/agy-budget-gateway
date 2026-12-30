import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getRoleCapabilities,
  type AdminApiToken,
  type IdpSourceConfig,
  type IdpStatusSummary,
  type OpsCapabilities,
  type RolesMatrixResponse,
  type UserRole,
} from '@agy/shared';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import {
  RoleChangeOwnedTokensNotice,
  filterActiveTokensForOwner,
  isRoleDowngrade,
} from '../../people/PersonDrawer';
import { RolesPostureStrip, resolveRolesOffboarding } from '../AccessRolesView';
import { TokenOwnerCell, resolveTokenOwner } from '../AccessTokensView';
import {
  AUTO_OFFBOARD_UNSUPPORTED_LABEL,
  AUTO_OFFBOARD_UNSUPPORTED_NOTE,
  SyncRulesCard,
  isOktaIssuerUrl,
  resolveDirectorySyncFailure,
  resolveProviderAutoOffboarding,
} from '../SyncRulesCard';

const originalWindow = (globalThis as { window?: unknown }).window;

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/access', search: '', hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
});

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

function makeSession(role: UserRole = 'org_admin'): Session {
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
    activeIdpProvider: 'entra_id',
    oidcSsoReady: true,
    oidcProviderLabel: 'Acme SSO',
    unmappedUserPolicy: 'deny',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
    modelGardenMaasOnly: true,
    allowPhase1StaticKeys: false,
    activePhase1KeyCount: 0,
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
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    },
    userId: `usr-${role}`,
    email: `${role}@acme.example`,
    teamId: 'team-1',
    buId: 'bu-1',
    tree: {
      billingMonth: '2026-12',
      totals: { activeUsers: 1, totalUsers: 1, activeTeams: 1, activeBusinessUnits: 1 },
      organizations: [
        {
          orgId: 'org-1',
          name: 'Acme',
          policy: { resetTimezone: 'UTC' },
          businessUnits: [],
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

function renderWithApp(element: ReactElement, role: UserRole = 'org_admin'): string {
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(SessionContext.Provider, { value: makeSession(role) }, element),
      ),
    ),
  );
}

function makeSource(overrides: Partial<IdpSourceConfig> = {}): IdpSourceConfig {
  return {
    sourceId: 'src-1',
    name: 'Primary IdP',
    provider: 'saml_sso',
    enabled: true,
    isPrimary: true,
    priority: 1,
    allowedDomains: ['acme.example'],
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
    clientSecretRef: null,
    scimEnabled: false,
    scimTokenConfigured: false,
    allowLocalSelfRegistration: false,
    unmappedUserPolicy: 'deny',
    defaultTeamId: null,
    syncIntervalMinutes: 15,
    autoOffboardEnabled: true,
    lastLiveTestAt: null,
    lastLiveTestStatus: null,
    lastLiveTestSummary: null,
    lastSyncAt: '2026-12-30T01:00:00.000Z',
    lastSyncMode: null,
    lastSyncGroupsDiscovered: 0,
    lastOffboardSkippedReason: null,
    lastSyncFailedAt: null,
    lastSyncError: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-12-30T01:00:00.000Z',
    ...overrides,
  };
}

function makeStatus(overrides: Partial<IdpStatusSummary> = {}): IdpStatusSummary {
  return {
    overallStatus: 'connected',
    statusHeadline: 'Connected',
    statusDetail: 'Connected',
    remediation: null,
    authMode: 'oidc_sso',
    activeProvider: 'entra_id',
    primarySourceId: 'src-1',
    tenantOrDomain: 'acme.example',
    ssoReady: true,
    bootstrapAdminRetired: true,
    oidcRedirectUri: 'https://portal.acme.example/api/v1/auth/oidc/callback',
    controlPlaneServiceAccountEmail: null,
    sources: [],
    enabledSourceCount: 1,
    multiIdpPolicies: {
      accountLinkingPolicy: 'verified_email',
      multiIdpConflictPolicy: 'source_priority',
      crossSourceOffboardPolicy: 'primary_authoritative',
    },
    directorySync: {
      mode: 'directory_api_live',
      lastSyncAt: '2026-12-30T01:00:00.000Z',
      groupsDiscovered: 0,
      mappedGroupsCount: 0,
      activeUsersCount: 10,
      offboardedUsersCount: 1,
      multiSourceUsersCount: 0,
      identityConflictCount: 0,
      autoOffboardEnabled: true,
      syncIntervalMinutes: 15,
      lastOffboardSkippedReason: null,
      lastSyncFailedAt: null,
      lastSyncError: null,
    },
    lastLiveTest: { testedAt: null, status: null, summary: null },
    roleManagementMode: 'platform_managed',
    autoOffboardEnabled: true,
    syncIntervalMinutes: 15,
    nextScheduledSyncAt: null,
    offboardedByIdpCount: 1,
    ...overrides,
  } as IdpStatusSummary;
}

function makeRolesMatrix(
  overrides: Partial<RolesMatrixResponse & { supportsAutoOffboarding?: boolean }> = {},
): RolesMatrixResponse & { supportsAutoOffboarding?: boolean } {
  return {
    authPosture: 'idp_enforced',
    roleManagementMode: 'platform_managed',
    activeProvider: 'saml_sso',
    autoOffboardEnabled: true,
    syncIntervalMinutes: 15,
    currentUserRole: 'org_admin',
    scopeLabel: 'Full organization',
    roles: [],
    segregationOfDuties: [],
    ...overrides,
  };
}

function makeToken(overrides: Partial<AdminApiToken> = {}): AdminApiToken {
  return {
    tokenId: 'tok-1',
    name: 'Nightly export',
    tokenPrefix: 'pat_agy_123456',
    role: 'org_admin',
    buId: null,
    teamId: null,
    scopes: [],
    ownerUserId: 'usr-1',
    ownerDisplayName: 'Alex Rivera',
    ownerEmail: 'alex@acme.example',
    expiresAt: null,
    lastUsedAt: null,
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Release 1 Item #5: token owner column and role-change notice', () => {
  it('resolves display name + email, falls back to ownerUserId, then System', () => {
    expect(resolveTokenOwner(makeToken())).toEqual({
      primary: 'Alex Rivera',
      secondary: 'alex@acme.example',
      isFallback: false,
    });
    expect(
      resolveTokenOwner(makeToken({ ownerDisplayName: null, ownerEmail: 'alex@acme.example' })),
    ).toEqual({
      primary: 'alex@acme.example',
      secondary: null,
      isFallback: false,
    });
    expect(
      resolveTokenOwner(
        makeToken({ ownerDisplayName: null, ownerEmail: null, ownerUserId: 'usr-99' }),
      ),
    ).toEqual({
      primary: 'usr-99',
      secondary: null,
      isFallback: true,
    });
    expect(
      resolveTokenOwner(makeToken({ ownerDisplayName: null, ownerEmail: null, ownerUserId: null })),
    ).toEqual({
      primary: 'System',
      secondary: null,
      isFallback: true,
    });

    const cellHtml = renderToStaticMarkup(
      createElement('table', null, createElement('tbody', null, createElement('tr', null, createElement(TokenOwnerCell, { token: makeToken() })))),
    );
    expect(cellHtml).toContain('admin-token-owner-tok-1');
    expect(cellHtml).toContain('Alex Rivera');
    expect(cellHtml).toContain('alex@acme.example');

    const viewSrc = readFileSync(resolve(import.meta.dirname, '../AccessTokensView.tsx'), 'utf8');
    expect(viewSrc).toContain('<Th>Owner</Th>');
  });

  it('detects role downgrades and filters active tokens for the owner', () => {
    expect(isRoleDowngrade('org_admin', 'developer')).toBe(true);
    expect(isRoleDowngrade('org_admin', 'bu_admin')).toBe(true);
    expect(isRoleDowngrade('bu_admin', 'team_manager')).toBe(true);
    expect(isRoleDowngrade('developer', 'org_admin')).toBe(false);
    expect(isRoleDowngrade('bu_admin', 'bu_admin')).toBe(false);

    const matched = filterActiveTokensForOwner(
      [
        makeToken({ tokenId: 't1', ownerUserId: 'usr-1', status: 'active' }),
        makeToken({ tokenId: 't2', ownerUserId: 'usr-1', status: 'revoked' }),
        makeToken({ tokenId: 't3', ownerUserId: 'usr-2', status: 'active' }),
      ],
      'usr-1',
    );
    expect(matched.map((t) => t.tokenId)).toEqual(['t1']);
  });

  it('renders a compact bounded amber notice when lowering a user who owns active tokens', () => {
    expect(
      renderToStaticMarkup(createElement(RoleChangeOwnedTokensNotice, { tokens: [] })),
    ).toBe('');

    const sevenTokens = Array.from({ length: 7 }, (_, i) => ({
      tokenId: `tok-${i + 1}`,
      name: `Automation token ${i + 1}`,
    }));
    const html = renderToStaticMarkup(
      createElement(RoleChangeOwnedTokensNotice, { tokens: sevenTokens, truncated: true }),
    );
    expect(html).toContain('person-role-change-tokens-warning');
    expect(html).toContain('Tokens that need the old role will stop working after this change.');
    expect(html).toContain('Automation token 1');
    expect(html).toContain('Automation token 5');
    expect(html).not.toContain('Automation token 6');
    expect(html).toContain('+2 more');
    expect(html).toContain('Checked the first 200 active tokens.');
  });
});

describe('Release 1 Item #13: honest offboarding wording', () => {
  it('detects Okta HTTPS issuers and evaluates auto-offboarding support accurately', () => {
    expect(isOktaIssuerUrl('https://acme.okta.com/oauth2/default')).toBe(true);
    expect(isOktaIssuerUrl('https://acme.oktapreview.com')).toBe(true);
    expect(isOktaIssuerUrl('http://acme.okta.com')).toBe(false);
    expect(isOktaIssuerUrl('https://keycloak.acme.example/realms/main')).toBe(false);

    expect(resolveProviderAutoOffboarding({ provider: 'standalone_local' })).toEqual({
      local: true,
      supported: false,
      mode: 'local',
    });
    expect(resolveProviderAutoOffboarding({ provider: 'gcp_cloud_identity' })).toEqual({
      local: false,
      supported: true,
      mode: 'directory_sync',
    });
    expect(resolveProviderAutoOffboarding({ provider: 'entra_id' })).toEqual({
      local: false,
      supported: true,
      mode: 'directory_sync',
    });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'generic_oidc',
        primarySource: makeSource({
          provider: 'generic_oidc',
          oidcIssuerUrl: 'https://acme.okta.com',
          clientSecretRef: null,
        }),
      }),
    ).toEqual({ local: false, supported: false, mode: 'reauth_30d' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'generic_oidc',
        primarySource: makeSource({
          provider: 'generic_oidc',
          oidcIssuerUrl: 'https://acme.okta.com',
          clientSecretRef: 'projects/p/secrets/okta/versions/latest',
        }),
      }),
    ).toEqual({ local: false, supported: true, mode: 'directory_sync' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'generic_oidc',
        primarySource: makeSource({
          provider: 'generic_oidc',
          oidcIssuerUrl: 'https://keycloak.acme.example/realms/corp',
          clientSecretRef: 'projects/p/secrets/kc/versions/latest',
        }),
      }),
    ).toEqual({ local: false, supported: false, mode: 'reauth_30d' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'saml_sso',
        primarySource: makeSource({
          provider: 'saml_sso',
          scimEnabled: true,
          scimTokenConfigured: false,
        }),
      }),
    ).toEqual({ local: false, supported: false, mode: 'reauth_30d' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'saml_sso',
        primarySource: makeSource({
          provider: 'saml_sso',
          scimEnabled: true,
          scimTokenConfigured: true,
        }),
      }),
    ).toEqual({ local: false, supported: true, mode: 'scim' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'generic_oidc',
        explicit: true,
        primarySource: makeSource({
          provider: 'generic_oidc',
          oidcIssuerUrl: 'https://acme.okta.com',
          clientSecretRef: null,
        }),
      }),
    ).toEqual({ local: false, supported: true, mode: 'directory_sync' });
    expect(
      resolveProviderAutoOffboarding({
        provider: 'entra_id',
        explicit: false,
      }),
    ).toEqual({ local: false, supported: false, mode: 'reauth_30d' });
  });

  it('shows 30-day sign-in text and amber note in RolesPostureStrip for SAML without SCIM', () => {
    const samlHtml = renderWithApp(
      createElement(RolesPostureStrip, {
        data: makeRolesMatrix({ activeProvider: 'saml_sso' }),
        sources: [makeSource({ provider: 'saml_sso', scimEnabled: false })],
        busy: false,
        canOpenPeople: true,
        canOpenSignIn: true,
        onRefresh: () => {},
      }),
    );
    expect(samlHtml).toContain(AUTO_OFFBOARD_UNSUPPORTED_LABEL);
    expect(samlHtml).toContain(AUTO_OFFBOARD_UNSUPPORTED_NOTE);
    expect(samlHtml).not.toContain('Every 15 min');

    expect(
      resolveRolesOffboarding(makeRolesMatrix({ activeProvider: 'standalone_local' })),
    ).toEqual({ label: 'Manual', showUnsupportedNote: false });

    const entraHtml = renderWithApp(
      createElement(RolesPostureStrip, {
        data: makeRolesMatrix({ activeProvider: 'entra_id', autoOffboardEnabled: true }),
        busy: false,
        canOpenPeople: true,
        canOpenSignIn: true,
        onRefresh: () => {},
      }),
    );
    expect(entraHtml).toContain('Every 15 min');
    expect(entraHtml).not.toContain('roles-no-auto-offboard-note');
  });

  it('shows 30-day sign-in text and amber note in SyncRulesCard for unsupported providers', () => {
    const samlSource = makeSource({ provider: 'saml_sso' });
    const html = renderWithApp(
      createElement(SyncRulesCard, {
        status: makeStatus({ activeProvider: 'saml_sso' }),
        config: null,
        primarySource: samlSource,
        hasExternalSource: true,
        canManageIdentity: true,
        offboardWarning: null,
        defaultOpen: true,
        onRefreshAll: async () => {},
        onAddSource: () => {},
      }),
    );
    expect(html).toContain(AUTO_OFFBOARD_UNSUPPORTED_LABEL);
    expect(html).toContain(AUTO_OFFBOARD_UNSUPPORTED_NOTE);
    expect(html).toContain('sync-no-auto-offboard-note');
    expect(html).not.toContain('Every 15 min');
    expect(html).not.toContain('auto-offboard on');
  });
});

describe('Release 1 Item #12: directory unreadable notice in SyncRulesCard', () => {
  it('ignores stale failures older than the last successful sync', () => {
    const recovered = makeStatus({
      directorySync: {
        ...makeStatus().directorySync,
        lastSyncAt: '2026-12-30T05:00:00.000Z',
        lastSyncFailedAt: '2026-12-30T03:00:00.000Z',
        lastSyncError: 'HTTP 401 client secret expired',
      },
    });
    expect(
      resolveDirectorySyncFailure({ status: recovered, config: null, primarySource: null }),
    ).toBeNull();
  });

  it('renders an error banner and badge when lastSyncFailedAt is newer than lastSyncAt', () => {
    const failing = makeStatus({
      overallStatus: 'connected',
      directorySync: {
        ...makeStatus().directorySync,
        lastSyncAt: '2026-12-30T01:00:00.000Z',
        lastSyncFailedAt: '2026-12-30T04:15:00.000Z',
        lastSyncError: 'HTTP 401: client secret expired',
      },
    });

    const html = renderWithApp(
      createElement(SyncRulesCard, {
        status: failing,
        config: null,
        primarySource: null,
        hasExternalSource: true,
        canManageIdentity: true,
        offboardWarning: null,
        defaultOpen: false,
        onRefreshAll: async () => {},
        onAddSource: () => {},
      }),
    );

    expect(html).toContain('directory-sync-error-banner');
    expect(html).toContain('Directory could not be read since Dec 30, 04:15.');
    expect(html).toContain('HTTP 401: client secret expired');
    expect(html).toContain('Could not read directory');
    expect(html).not.toContain('>Connected<');
  });
});
