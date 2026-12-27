import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});
import {
  ROLE_PERMISSIONS_MATRIX,
  getRoleCapabilities,
  type OpsCapabilities,
  type ServiceAccount,
  type UserRole,
} from '@agy/shared';
import type { EnrichedAccessReviewWithItems } from '../../../api/client';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { AccessAutomationView } from '../AccessAutomationView';
import { AccessDevicesView, DeviceOnboardingCard } from '../AccessDevicesView';
import { WorkloadIntegrationDialog, resolveWorkloadEndpoints } from '../AccessWorkloadsView';
import { ReviewDrawer } from '../ReviewDrawer';
import { PAT_SCOPE_DOMAINS, TokenDrawer } from '../TokenDrawer';
import { WorkloadDrawer } from '../WorkloadDrawer';
import { PERMISSIONS } from '../roleData';

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;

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
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { body: {} },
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
  if (originalDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
  }
});

function makeSession(
  role: UserRole = 'org_admin',
  capOverrides: Partial<OpsCapabilities> = {},
  userId = `usr-${role}`,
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
    iapProtected: false,
    brokerPublicUrl: 'https://gateway.acme.corp/agy-broker',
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
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: capabilities.allowPhase1StaticKeys === true,
      activePhase1KeyCount: capabilities.activePhase1KeyCount ?? 0,
    },
    userId,
    email: `${role}@acme.example`,
    teamId: 'team-platform',
    buId: 'bu-eng',
    tree: {
      billingMonth: '2026-12',
      totals: { activeUsers: 10, totalUsers: 10, activeTeams: 1, activeBusinessUnits: 1 },
      organizations: [
        {
          orgId: 'org-1',
          name: 'Acme',
          businessUnits: [
            {
              buId: 'bu-eng',
              name: 'Engineering',
              active: true,
              createdAt: '2026-01-01T00:00:00Z',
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

function renderWithSession(
  element: ReactElement,
  role: UserRole = 'org_admin',
  capOverrides: Partial<OpsCapabilities> = {},
  userId?: string,
): string {
  return renderToStaticMarkup(
    createElement(
      RouterProvider,
      null,
      createElement(
        ToastProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: makeSession(role, capOverrides, userId) },
          element,
        ),
      ),
    ),
  );
}

describe('Identity & Access Automation, Devices Folding, ReviewDrawer & 1:1 Roles Parity', () => {
  it('consolidates AccessPage to 5 clean tabs using AccessAutomationView (no standalone keys/workloads/tokens branches)', () => {
    const accessPageSrc = readFileSync(
      resolve(import.meta.dirname, '../../../pages/AccessPage.tsx'),
      'utf8',
    );
    expect(accessPageSrc).toContain('AccessAutomationView');
    expect(accessPageSrc).toContain("view === 'automation'");
    expect(accessPageSrc).not.toContain("view === 'keys'");
    expect(accessPageSrc).not.toContain("view === 'workloads'");
    expect(accessPageSrc).not.toContain("view === 'tokens'");
  });

  it('renders IAP-aware AccessAutomationView disabling API token creation behind Cloud Run IAP', () => {
    stubLocation('/access/automation');

    const iapHtml = renderWithSession(
      createElement(AccessAutomationView, {
        open: false,
        onOpen: () => {},
        onClose: () => {},
      }),
      'org_admin',
      { iapProtected: true },
    );
    expect(iapHtml).toContain('access-automation-view');
    expect(iapHtml).toContain('CI/CD workloads');
    expect(iapHtml).toContain('Control plane API tokens');
    expect(iapHtml).toContain('admin-tokens-iap-notice');
    expect(iapHtml).toContain('Google OIDC service accounts');
    expect(iapHtml).toMatch(/id="btn-mint-admin-token"[^>]*disabled/);

    const nonIapHtml = renderWithSession(
      createElement(AccessAutomationView, {
        open: false,
        onOpen: () => {},
        onClose: () => {},
      }),
      'org_admin',
      { iapProtected: false },
    );
    expect(nonIapHtml).not.toContain('admin-tokens-iap-notice');
    expect(nonIapHtml).not.toMatch(/id="btn-mint-admin-token"[^>]*disabled/);
  });

  it('renders WorkloadIntegrationDialog with copyable saId, exact /agy-broker/workload-exchange URL, audience, and CI snippets', () => {
    stubLocation('/access/automation');
    const sa: ServiceAccount = {
      saId: 'sa-pr-reviewer',
      name: 'GitHub PR Reviewer',
      description: 'Reviews backend pull requests',
      ownerUserId: 'usr-org_admin',
      orgId: 'org-1',
      buId: 'bu-eng',
      teamId: 'team-platform',
      wifIssuer: 'https://token.actions.githubusercontent.com',
      wifSubjectPattern: 'repo:acme/api:ref:refs/heads/main',
      wifAudience: 'https://portal.acme.corp',
      allowedCidrs: [],
      allowedModelIds: ['gemini-2.5-pro'],
      monthlyUsdLimit: 250,
      status: 'active',
      expiresAt: null,
      lastUsedAt: null,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };

    const resolved = resolveWorkloadEndpoints({
      gatewayPublicHost: 'https://gateway.acme.corp/',
      controlPlaneHost: 'https://portal.acme.corp/app',
      wifAudience: sa.wifAudience,
    });
    expect(resolved.exchangeUrl).toBe('https://gateway.acme.corp/agy-broker/workload-exchange');
    expect(resolved.audience).toBe('https://portal.acme.corp');

    const html = renderWithSession(
      createElement(WorkloadIntegrationDialog, {
        workload: sa,
        gatewayPublicHost: 'https://gateway.acme.corp',
        controlPlaneHost: 'https://portal.acme.corp',
        justCreated: true,
        onClose: () => {},
      }),
    );
    expect(html).toContain('workload-integration-guide-dialog');
    expect(html).toContain('sa-pr-reviewer');
    expect(html).toContain('https://gateway.acme.corp/agy-broker/workload-exchange');
    expect(html).toContain('GitHub Actions');
    expect(html).toContain('GitLab CI');
    expect(html).toContain('curl');
  });

  it('exposes allowedModelIds and wifAudience in WorkloadDrawer, and structured scopes + required BU/team selectors in TokenDrawer', () => {
    stubLocation('/access/automation');
    const workloadDrawerHtml = renderWithSession(
      createElement(WorkloadDrawer, {
        open: true,
        onClose: () => {},
        onCreated: () => {},
      }),
    );
    expect(workloadDrawerHtml).toContain('wi-audience');
    expect(workloadDrawerHtml).toContain('wi-allowed-models-section');

    const tokenDrawerHtml = renderWithSession(
      createElement(TokenDrawer, {
        open: true,
        onClose: () => {},
        onCreated: () => {},
      }),
    );
    expect(tokenDrawerHtml).toContain('pat-scopes-section');
    expect(tokenDrawerHtml).toContain('Full role permissions');
    expect(tokenDrawerHtml).not.toContain('comma-separated');
    expect(PAT_SCOPE_DOMAINS.map((d) => d.id)).toEqual([
      'budgets',
      'models',
      'analytics',
      'finops',
      'logs',
      'identity',
      'users',
      'hierarchy',
      'ops',
    ]);
  });

  it('folds legacy static keys inside AccessDevicesView only when enabled or active > 0, and adapts link copy for bu_admin', () => {
    stubLocation('/access/devices');

    const cleanDevicesHtml = renderWithSession(createElement(AccessDevicesView), 'org_admin', {
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    });
    expect(cleanDevicesHtml).not.toContain('devices-legacy-keys-remediation');

    const legacyDevicesHtml = renderWithSession(createElement(AccessDevicesView), 'org_admin', {
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 3,
    });
    expect(legacyDevicesHtml).toContain('devices-legacy-keys-remediation');
    expect(legacyDevicesHtml).toContain('3 active');

    const buOnboardingHtml = renderWithSession(
      createElement(DeviceOnboardingCard, {
        empty: true,
        channel: 'ide_extension',
        canSeeInstallers: true,
        canEditInstallers: false,
        copied: false,
        onCopySetupLink: () => {},
      }),
      'bu_admin',
    );
    expect(buOnboardingHtml).toContain('View extension &amp; MDM kits');
    expect(buOnboardingHtml).not.toContain('Configure extension &amp; MDM');
  });

  it('hides checkboxes and downgrade/revoke actions for bu_admin on org_admin and self rows in ReviewDrawer', () => {
    stubLocation('/access/reviews');
    const startedReview: EnrichedAccessReviewWithItems = {
      reviewId: 'rev-1',
      name: 'Q4 Access Review',
      quarterLabel: '2026-Q4',
      scopeType: 'bu',
      scopeId: 'bu-eng',
      status: 'open',
      dueDate: '2026-12-31',
      createdBy: 'admin@acme.example',
      createdAt: '2026-12-01T00:00:00Z',
      completedAt: null,
      updatedAt: '2026-12-01T00:00:00Z',
      totalItems: 3,
      pendingItems: 3,
      certifiedItems: 0,
      revokedItems: 0,
      downgradedItems: 0,
      items: [
        {
          itemId: 'item-org-admin',
          reviewId: 'rev-1',
          userId: 'usr-org-admin',
          userEmail: 'boss@acme.example',
          displayName: 'Org Boss',
          buId: 'bu-eng',
          teamId: 'team-platform',
          currentRole: 'org_admin',
          currentStatus: 'active',
          activeKeyCount: 0,
          activeDeviceCount: 1,
          decision: 'pending',
          newRole: null,
          reviewerEmail: null,
          decidedAt: null,
          decisionNote: null,
          createdAt: '2026-12-01T00:00:00Z',
          monthlyUsdLimit: 500,
          monthlyUncapped: false,
        },
        {
          itemId: 'item-self',
          reviewId: 'rev-1',
          userId: 'usr-bu-self',
          userEmail: 'bu@acme.example',
          displayName: 'BU Self',
          buId: 'bu-eng',
          teamId: 'team-platform',
          currentRole: 'bu_admin',
          currentStatus: 'active',
          activeKeyCount: 0,
          activeDeviceCount: 1,
          decision: 'pending',
          newRole: null,
          reviewerEmail: null,
          decidedAt: null,
          decisionNote: null,
          createdAt: '2026-12-01T00:00:00Z',
          monthlyUsdLimit: 300,
          monthlyUncapped: false,
        },
        {
          itemId: 'item-dev',
          reviewId: 'rev-1',
          userId: 'usr-dev',
          userEmail: 'dev@acme.example',
          displayName: 'Dev User',
          buId: 'bu-eng',
          teamId: 'team-platform',
          currentRole: 'developer',
          currentStatus: 'active',
          activeKeyCount: 0,
          activeDeviceCount: 1,
          decision: 'pending',
          newRole: null,
          reviewerEmail: null,
          decidedAt: null,
          decisionNote: null,
          createdAt: '2026-12-01T00:00:00Z',
          monthlyUsdLimit: 100,
          monthlyUncapped: false,
        },
      ],
    };

    const html = renderWithSession(
      createElement(ReviewDrawer, {
        reviewId: 'rev-1',
        started: startedReview,
        canWrite: true,
        onClose: () => {},
        onDecided: () => {},
      }),
      'bu_admin',
      {},
      'usr-bu-self',
    );
    expect(html).not.toContain('access-review-select-item-org-admin');
    expect(html).not.toContain('access-review-select-item-self');
    expect(html).toContain('access-review-select-item-dev');
    expect(html).toContain('Managed by org admin');
    expect(html).toContain('Your account');
    expect(html).not.toContain('More actions for Org Boss');
    expect(html).not.toContain('More actions for BU Self');
    expect(html).toContain('More actions for Dev User');
  });

  it('maintains 100% 1:1 runtime parity in roleData.ts and exposes Sign-in quick-link to bu_admin in AccessRolesView', () => {
    const byRole = new Map(ROLE_PERMISSIONS_MATRIX.map((e) => [e.role, e]));
    const cell = (permId: string, role: UserRole) => {
      const perm = PERMISSIONS.find((p) => p.id === permId);
      expect(perm, `Missing permission row ${permId}`).toBeDefined();
      return perm!.resolve(byRole.get(role)!);
    };

    // Split Costs vs Savings, adoption & chargeback
    expect(cell('costs', 'security_auditor')).toEqual({ level: 'readonly', label: 'Read' });
    expect(cell('savings_chargeback', 'security_auditor')).toEqual({ level: 'none', label: 'None' });
    expect(cell('savings_chargeback', 'finops_viewer')).toEqual({ level: 'readonly', label: 'Read' });

    // Models & routing
    expect(cell('models_routing', 'security_auditor')).toEqual({ level: 'none', label: 'None' });
    expect(cell('models_routing', 'developer')).toEqual({ level: 'none', label: 'None' });
    expect(cell('models_routing', 'org_admin')).toEqual({ level: 'full', label: 'Full' });

    // Guardrails & policy simulator
    expect(cell('guardrails_simulator', 'org_admin')).toEqual({ level: 'full', label: 'Full' });
    expect(cell('guardrails_simulator', 'bu_admin')).toEqual({ level: 'readonly', label: 'Read' });
    expect(cell('guardrails_simulator', 'team_manager')).toEqual({ level: 'scoped', label: 'Simulator' });
    expect(cell('guardrails_simulator', 'security_auditor')).toEqual({
      level: 'scoped',
      label: 'Prompt protection & self-test',
    });

    // Organization & people
    expect(cell('org_and_people', 'org_admin')).toEqual({ level: 'full', label: 'Full' });
    expect(cell('org_and_people', 'bu_admin')).toEqual({ level: 'scoped', label: 'Scoped write' });
    expect(cell('org_and_people', 'team_manager')).toEqual({ level: 'readonly', label: 'Read' });
    expect(cell('org_and_people', 'finops_viewer')).toEqual({ level: 'readonly', label: 'Read' });
    expect(cell('org_and_people', 'security_auditor')).toEqual({ level: 'none', label: 'None' });

    // Explicit Automation & Access reviews rows
    expect(cell('automation', 'org_admin')).toEqual({ level: 'full', label: 'Full' });
    expect(cell('automation', 'bu_admin')).toEqual({ level: 'scoped', label: 'Own business unit' });
    expect(cell('automation', 'team_manager')).toEqual({ level: 'none', label: 'None' });

    expect(cell('access_reviews', 'org_admin')).toEqual({ level: 'full', label: 'Full' });
    expect(cell('access_reviews', 'bu_admin')).toEqual({ level: 'scoped', label: 'Own business unit' });
    expect(cell('access_reviews', 'security_auditor')).toEqual({ level: 'readonly', label: 'Read' });
    expect(cell('access_reviews', 'finops_viewer')).toEqual({ level: 'none', label: 'None' });

    // AccessRolesView shows Sign-in quick-link to bu_admin
    const rolesViewSrc = readFileSync(resolve(import.meta.dirname, '../AccessRolesView.tsx'), 'utf8');
    expect(rolesViewSrc).toContain('can.canManageIdentityAndSync || can.canViewIdentityReadOnly');
  });
});
