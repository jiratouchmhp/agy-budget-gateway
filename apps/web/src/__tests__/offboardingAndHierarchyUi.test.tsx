import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type HierarchyTreeResponse,
  type IdpGroupMapping,
  type IdpStatusSummary,
  type PaginatedUsersResponse,
  type RevokeUserResponse,
  type UserNode,
  type UserOffboardImpact,
  type UserRole,
} from '@agy/shared';
import {
  GroupRulesCard,
  findPriorityTieMappingIds,
} from '../components/access/GroupRulesCard';
import {
  PlannedActionsTable,
  SyncPreviewContent,
} from '../components/access/SyncPreviewDrawer';
import { SyncRulesCard } from '../components/access/SyncRulesCard';
import type { DetailedIdpSyncResult } from '../components/access/signInData';
import { formatAdminActionLabel } from '../components/audit/auditUtils';
import type { DirectoryPerson } from '../components/budgets/budgetsUtils';
import { UserIdentitiesContent } from '../components/identity/UserIdentitiesDrawer';
import {
  OffboardUserModal,
  formatOffboardToastSummary,
} from '../components/people/OffboardUserModal';
import { PeopleBulkBar } from '../components/people/PeopleBulkBar';
import { PeopleTable } from '../components/people/PeopleTable';
import { PeopleToolbar } from '../components/people/PeopleToolbar';
import { RehireUserModal } from '../components/people/RehireUserModal';
import {
  buildOffboardedTooltip,
  formatStatusSourceMeta,
  isCircuitBreakerPausedWarning,
  resolveSecondaryTeams,
  sanitizeCircuitBreakerWarning,
} from '../components/people/offboardingMeta';
import { parsePeopleFilters } from '../components/people/peopleFilters';
import { usePersonMenu } from '../components/people/usePersonMenu';
import { ToastProvider } from '../components/ToastProvider';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const originalWindow = (globalThis as { window?: unknown }).window;
let pushedUrls: string[] = [];

beforeEach(() => {
  pushedUrls = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/people', search: '', hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      scrollTo: () => {},
      history: {
        pushState: (_state: unknown, _title: string, url?: string) => {
          if (typeof url === 'string') pushedUrls.push(url);
        },
        replaceState: () => {},
      },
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

const MOCK_TREE = {
  billingMonth: '2026-12',
  generatedAt: '2026-12-27T04:00:00.000Z',
  organizations: [
    {
      orgId: 'org-acme',
      name: 'Acme Corp',
      policy: {
        scopeType: 'org',
        scopeId: 'org-acme',
        monthlyUsdLimit: 5000,
        dailyUsdLimit: null,
        monthlyUncapped: false,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        downgradeTargetModelId: null,
        allowedModels: [],
        resetTimezone: 'UTC',
      },
      businessUnits: [],
    },
  ],
} as unknown as HierarchyTreeResponse;

function makeSession(role: UserRole = 'org_admin', userId = 'u-admin'): Session {
  return {
    role,
    can: getRoleCapabilities(role),
    userId,
    email: 'admin@acme.example',
    displayName: 'Org Admin',
    orgId: 'org-acme',
    buId: 'bu-eng',
    teamId: 'team-core',
    authMode: 'local_pilot',
    localAuthEnabled: true,
    capabilities: {} as Session['capabilities'],
    tree: MOCK_TREE,
    treeError: null,
    inboxCount: 0,
    reloadTree: async () => {},
    refreshInbox: () => {},
    refresh: async () => {},
  } as unknown as Session;
}

function wrap(node: React.ReactElement, role: UserRole = 'org_admin', userId = 'u-admin') {
  return createElement(
    SessionContext.Provider,
    { value: makeSession(role, userId) },
    createElement(RouterProvider, null, createElement(ToastProvider, null, node)),
  );
}

function makePerson(overrides: Partial<DirectoryPerson> = {}): DirectoryPerson {
  return {
    userId: 'u-1',
    idpProvider: 'entra_id',
    idpSubject: 'sub-1',
    email: 'alex@acme.example',
    displayName: 'Alex Rivera',
    orgId: 'org-acme',
    buId: 'bu-eng',
    buName: 'Engineering',
    teamId: 'team-core',
    teamName: 'Core Platform',
    role: 'developer',
    userStatus: 'active',
    statusSource: 'idp',
    activeKeyCount: 1,
    monthlySpendUsd: 42.5,
    dailySpendUsd: 4.2,
    effectiveLimitUsd: 200,
    dailyLimitUsd: 25,
    monthlyUncapped: false,
    utilizationPct: 21.25,
    activeTopupUsd: 0,
    status: 'healthy',
    effectiveStatus: 'healthy',
    requestCount: 120,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    policy: {
      policyId: 'pol-u-1',
      scopeType: 'user',
      scopeId: 'u-1',
      monthlyUsdLimit: 200,
      dailyUsdLimit: 25,
      monthlyUncapped: false,
      alertPct1: 75,
      alertPct2: 90,
      downgradePct: 95,
      hardStopPct: 100,
      downgradeTargetModelId: null,
      allowedModelIds: [],
      resetTimezone: 'UTC',
      allowanceSource: 'default',
      activeTopups: [],
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    ...overrides,
  } as unknown as DirectoryPerson;
}

describe('OffboardUserModal & offboarding toast summary', () => {
  const sampleImpact: UserOffboardImpact = {
    userId: 'u-departing',
    email: 'jordan@acme.example',
    displayName: 'Jordan Kim',
    status: 'active',
    activeDevicesCount: 2,
    activeKeysCount: 3,
    activeAdminTokensCount: 1,
    ownedServiceAccountsCount: 2,
    ownedServiceAccountNames: ['ci-release-bot', 'nightly-eval-sa'],
    pendingTopupRequestsCount: 1,
    managedTeams: [{ teamId: 'team-core', name: 'Core Platform' }],
    managedBus: [{ buId: 'bu-eng', name: 'Engineering' }],
    secondaryMembershipCount: 1,
    isLastActiveOrgAdmin: false,
  };

  it('renders pre-flight revocation counts, amber handoff warnings, green reassurance, and default reason', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(OffboardUserModal, {
          user: {
            userId: 'u-departing',
            displayName: 'Jordan Kim',
            email: 'jordan@acme.example',
            teamName: 'Core Platform',
            role: 'team_manager',
          },
          initialImpact: sampleImpact,
          onClose: () => {},
          onOffboarded: () => {},
        }),
      ),
    );

    expect(html).toContain('Offboard Jordan Kim?');
    expect(html).toContain('Enrolled workstations &amp; devices');
    expect(html).toContain('Active API &amp; virtual keys');
    expect(html).toContain('Active Admin API tokens');
    expect(html).toContain('Pending budget top-up requests');
    expect(html).toContain('Auto-canceled');
    expect(html).toContain('Owned workload service accounts (2)');
    expect(html).toContain('ci-release-bot');
    expect(html).toContain('nightly-eval-sa');
    expect(html).toContain('Unit: Engineering');
    expect(html).toContain('Team: Core Platform');
    expect(html).toContain('Historical spend and audit logs remain intact');
    expect(html).toContain('value="Employee departed"');
    expect(html).not.toContain('offboard-last-admin-blocker');
  });

  it('blocks confirmation when target user is the last active organization admin', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(OffboardUserModal, {
          user: {
            userId: 'u-sole-admin',
            displayName: 'Sole Admin',
            email: 'sole@acme.example',
            role: 'org_admin',
          },
          initialImpact: {
            ...sampleImpact,
            userId: 'u-sole-admin',
            isLastActiveOrgAdmin: true,
          },
          onClose: () => {},
          onOffboarded: () => {},
        }),
      ),
    );

    expect(html).toContain('offboard-last-admin-blocker');
    expect(html).toContain('Cannot offboard the last active organization admin');
    expect(html).toMatch(/data-testid="btn-confirm-offboard-user"[^>]*disabled/);
  });

  it('formats crisp revocation toast summaries for exact revoked counts', () => {
    const full: RevokeUserResponse = {
      userId: 'u-1',
      email: 'jordan@acme.example',
      status: 'offboarded',
      revokedKeysCount: 2,
      revokedDevicesCount: 1,
      revokedAdminTokensCount: 1,
      canceledTopupRequestsCount: 3,
      offboardedAt: '2026-12-27T04:00:00.000Z',
      revokedAt: '2026-12-27T04:00:00.000Z',
      reason: 'Employee departed',
    };
    expect(formatOffboardToastSummary(full)).toBe(
      'Revoked 1 device, 2 API keys, 1 admin token and canceled 3 pending top-ups. Historical spend remains in reports.',
    );

    const empty: RevokeUserResponse = {
      ...full,
      revokedKeysCount: 0,
      revokedDevicesCount: 0,
      revokedAdminTokensCount: 0,
      canceledTopupRequestsCount: 0,
    };
    expect(formatOffboardToastSummary(empty)).toContain('Access revoked immediately');
  });
});

describe('RehireUserModal (single & bulk restore)', () => {
  it('confirms primary team, role, and fresh IDE enrollment on single user rehire', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(RehireUserModal, {
          target: {
            kind: 'single',
            user: {
              userId: 'u-2',
              displayName: 'Sam Patel',
              email: 'sam@acme.example',
              teamName: 'Data Engineering',
              buName: 'Analytics',
              role: 'developer',
              userStatus: 'offboarded',
              statusSource: 'admin',
            },
          },
          busy: false,
          onClose: () => {},
          onConfirm: () => {},
        }),
      ),
    );

    expect(html).toContain('Rehire Sam Patel?');
    expect(html).toContain('Data Engineering');
    expect(html).toContain('Analytics');
    expect(html).toContain('Developer');
    expect(html).toContain('Manual');
    expect(html).toContain('Previous credentials stay revoked');
    expect(html).toContain('enrolls fresh using their IDE extension');
    expect(html).toContain('Restore &amp; rehire');
  });

  it('lists returning inactive people and notes already-active skips in bulk restore mode', () => {
    const html = renderToStaticMarkup(
      wrap(
        createElement(RehireUserModal, {
          target: {
            kind: 'bulk',
            users: [
              {
                userId: 'u-2',
                displayName: 'Sam Patel',
                email: 'sam@acme.example',
                teamName: 'Data Engineering',
                role: 'developer',
                userStatus: 'offboarded',
              },
              {
                userId: 'u-3',
                displayName: 'Maya Chen',
                email: 'maya@acme.example',
                teamName: 'Core Platform',
                role: 'team_manager',
                userStatus: 'suspended',
              },
              {
                userId: 'u-4',
                displayName: 'Active Dev',
                email: 'active@acme.example',
                teamName: 'Core Platform',
                role: 'developer',
                userStatus: 'active',
              },
            ],
          },
          busy: false,
          onClose: () => {},
          onConfirm: () => {},
        }),
      ),
    );

    expect(html).toContain('Restore 2 people?');
    expect(html).toContain('1 already-active person will be skipped.');
    expect(html).toContain('Sam Patel');
    expect(html).toContain('Maya Chen');
    expect(html).toContain('returning users enroll fresh');
  });
});

describe('auditUtils human-written admin action labels', () => {
  it('maps all offboarding, reactivation, SCIM, IdP, and multi-team membership actions cleanly', () => {
    expect(formatAdminActionLabel('user.offboard')).toBe('User offboarded');
    expect(formatAdminActionLabel('user.suspend')).toBe('User suspended');
    expect(formatAdminActionLabel('user.reactivated')).toBe('User access restored');
    expect(formatAdminActionLabel('user.idp_offboarded')).toBe('Offboarded by directory sync');
    expect(formatAdminActionLabel('user.idp_reactivated')).toBe('Restored by directory sync');
    expect(formatAdminActionLabel('user.scim_offboarded')).toBe('Offboarded via SCIM');
    expect(formatAdminActionLabel('user.scim_reactivated')).toBe('Restored via SCIM');
    expect(formatAdminActionLabel('user.scim_created')).toBe('Provisioned via SCIM');
    expect(formatAdminActionLabel('user.membership_added')).toBe('Secondary team added');
    expect(formatAdminActionLabel('user.membership_removed')).toBe('Secondary team removed');
  });
});

describe('PeopleToolbar, PeopleTable, PeopleBulkBar & usePersonMenu', () => {
  it('renders clickable Offboarded (N) and Suspended (M) pills in PeopleToolbar', () => {
    const paginated = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-27T04:00:00.000Z',
      items: [],
      total: 42,
      page: 1,
      pageSize: 25,
      totalPages: 2,
      facets: {
        total: 42,
        active: 35,
        suspended: 3,
        offboarded: 4,
        healthy: 30,
        alert: 3,
        downgraded: 1,
        blocked: 1,
      },
    } as PaginatedUsersResponse;

    const html = renderToStaticMarkup(
      createElement(PeopleToolbar, {
        filters: parsePeopleFilters({}),
        setParams: () => {},
        units: [],
        teams: [],
        unitId: '',
        teamId: '',
        fixedUnit: false,
        data: paginated,
        filtered: false,
        onClear: () => {},
        actions: null,
      }),
    );

    expect(html).toContain('people-offboarded-chip');
    expect(html).toContain('Offboarded (4)');
    expect(html).toContain('people-suspended-chip');
    expect(html).toContain('Suspended (3)');
  });

  it('renders statusSource chips (Manual, SCIM, IdP sync), offboardedAt timestamp, and +N team badges in PeopleTable', () => {
    const offboardedManual = makePerson({
      userId: 'u-off-manual',
      displayName: 'Manual Exit',
      email: 'manual@acme.example',
      userStatus: 'offboarded',
      statusSource: 'admin',
      offboardedAt: '2026-12-26T04:00:00.000Z',
      offboardedReason: 'Employee departed',
    });
    const offboardedScim = makePerson({
      userId: 'u-off-scim',
      displayName: 'SCIM Exit',
      email: 'scim@acme.example',
      userStatus: 'offboarded',
      statusSource: 'idp',
      offboardedAt: '2026-12-26T10:00:00.000Z',
      offboardedReason: 'scim_deleted',
    });
    const suspendedIdp = makePerson({
      userId: 'u-susp-idp',
      displayName: 'IdP Synced',
      email: 'idp@acme.example',
      userStatus: 'suspended',
      statusSource: 'idp',
      secondaryTeamIds: ['team-ml', 'team-sec'],
      memberships: [
        {
          membershipId: 'm-1',
          userId: 'u-susp-idp',
          orgId: 'org-acme',
          buId: 'bu-eng',
          teamId: 'team-core',
          teamName: 'Core Platform',
          membershipType: 'primary',
          source: 'idp_group',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          membershipId: 'm-2',
          userId: 'u-susp-idp',
          orgId: 'org-acme',
          buId: 'bu-ai',
          teamId: 'team-ml',
          teamName: 'Applied ML',
          membershipType: 'secondary',
          source: 'idp_group',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    });
    const singleSecondary = makePerson({
      userId: 'u-multi-1',
      displayName: 'Matrix Dev',
      email: 'matrix@acme.example',
      secondaryTeamIds: ['team-ml'],
    });

    const teamNames = new Map([
      ['team-core', 'Core Platform'],
      ['team-ml', 'Applied ML'],
      ['team-sec', 'Security Ops'],
    ]);

    const html = renderToStaticMarkup(
      createElement(PeopleTable, {
        people: [offboardedManual, offboardedScim, suspendedIdp, singleSecondary],
        version: 1,
        capUsageByScopeId: new Map(),
        teamNameById: teamNames,
        sort: 'spend_desc',
        onSort: () => {},
        actions: () => ({ items: [] }),
      }),
    );

    expect(html).toContain('Manual');
    expect(html).toContain('SCIM');
    expect(html).toContain('IdP sync');
    expect(html).toContain('Employee departed');
    expect(html).toContain('Removed via SCIM');
    expect(html).toContain('people-offboarded-at-u-off-manual');
    expect(html).toContain('people-secondary-teams-u-multi-1');
    expect(html).toContain('+1 team');
    expect(html).toContain('Additional teams: Applied ML');
    expect(html).toContain('people-secondary-teams-u-susp-idp');
    expect(html).toContain('+2 teams');
    expect(html).toContain('Additional teams: Applied ML, Security Ops');

    expect(formatStatusSourceMeta(offboardedManual).label).toBe('Manual');
    expect(formatStatusSourceMeta(offboardedScim).label).toBe('SCIM');
    expect(formatStatusSourceMeta(suspendedIdp).label).toBe('IdP sync');
    expect(buildOffboardedTooltip(offboardedManual)).toContain('Reason: Employee departed');
    expect(resolveSecondaryTeams(suspendedIdp, teamNames).map((t) => t.teamName)).toEqual([
      'Applied ML',
      'Security Ops',
    ]);
  });

  it('renders Restore selected button in PeopleBulkBar alongside Suspend and Offboard selected', () => {
    const enabledHtml = renderToStaticMarkup(
      createElement(PeopleBulkBar, {
        count: 2,
        inactiveCount: 1,
        busy: false,
        isOrgAdmin: true,
        canBulkApplyCaps: true,
        canManageUsers: true,
        units: [],
        onSetCap: () => {},
        onAssign: async () => {},
        onStatus: () => {},
        onRestore: () => {},
        onClear: () => {},
      }),
    );
    expect(enabledHtml).toContain('bulk-restore-btn');
    expect(enabledHtml).toContain('Restore selected');
    expect(enabledHtml).not.toMatch(/data-testid="bulk-restore-btn"[^>]*disabled/);

    const disabledHtml = renderToStaticMarkup(
      createElement(PeopleBulkBar, {
        count: 2,
        inactiveCount: 0,
        busy: false,
        isOrgAdmin: true,
        canBulkApplyCaps: true,
        canManageUsers: true,
        units: [],
        onSetCap: () => {},
        onAssign: async () => {},
        onStatus: () => {},
        onRestore: () => {},
        onClear: () => {},
      }),
    );
    expect(disabledHtml).toMatch(/data-testid="bulk-restore-btn"[^>]*disabled/);
  });

  it('wires View audit history, OffboardUserModal, RehireUserModal, and self-offboard protection in usePersonMenu', () => {
    const onOffboardUser = vi.fn();
    const onRehireUser = vi.fn();
    let capturedActiveItems: ReturnType<ReturnType<typeof usePersonMenu>> = [];
    let capturedSelfItems: ReturnType<ReturnType<typeof usePersonMenu>> = [];
    let capturedOffboardedItems: ReturnType<ReturnType<typeof usePersonMenu>> = [];

    function Harness() {
      const build = usePersonMenu({
        canViewIdentity: true,
        openIdentitiesDrawer: () => {},
        setEntityDrawer: () => {},
        setTopUpTarget: () => {},
        setDeleteTarget: () => {},
        setConfirmAction: () => {},
        onOffboardUser,
        onRehireUser,
      });
      capturedActiveItems = build(makePerson({ userId: 'u-other', email: 'dev@acme.example' }), {
        isSelf: false,
        canManageThisUser: true,
        canEmergencyTopUpUser: true,
        canRequestTopUpUser: false,
      });
      capturedSelfItems = build(makePerson({ userId: 'u-admin', email: 'admin@acme.example' }), {
        isSelf: true,
        canManageThisUser: false,
        canEmergencyTopUpUser: true,
        canRequestTopUpUser: false,
      });
      capturedOffboardedItems = build(
        makePerson({ userId: 'u-left', email: 'left@acme.example', userStatus: 'offboarded' }),
        {
          isSelf: false,
          canManageThisUser: true,
          canEmergencyTopUpUser: false,
          canRequestTopUpUser: false,
        },
      );
      return null;
    }

    renderToStaticMarkup(wrap(createElement(Harness)));

    const auditHistoryItem = capturedActiveItems.find((i) => i.id === 'view-audit-history');
    expect(auditHistoryItem?.label).toBe('View audit history');
    auditHistoryItem?.onSelect?.();
    expect(pushedUrls.some((url) => url === '/audit/changes?q=dev%40acme.example')).toBe(true);

    const offboardItem = capturedActiveItems.find((i) => i.id === 'offboard');
    expect(offboardItem?.label).toBe('Offboard user');
    offboardItem?.onSelect?.();
    expect(onOffboardUser).toHaveBeenCalledTimes(1);

    const restoreItem = capturedOffboardedItems.find((i) => i.id === 'restore');
    expect(restoreItem?.label).toBe('Restore access');
    restoreItem?.onSelect?.();
    expect(onRehireUser).toHaveBeenCalledTimes(1);

    const selfProtected = capturedSelfItems.find((i) => i.id === 'offboard-self-protected');
    expect(selfProtected?.disabled).toBe(true);
    expect(selfProtected?.hint).toContain('cannot offboard your own account');
  });
});

describe('SyncRulesCard, SyncPreviewDrawer, GroupRulesCard & UserIdentitiesDrawer', () => {
  const sampleStatus: IdpStatusSummary = {
    overallStatus: 'ready',
    activeProvider: 'entra_id',
    authMode: 'oidc_sso',
    ssoReady: true,
    syncMode: 'directory_api_live',
    roleManagementMode: 'idp_group_mapped',
    syncIntervalMinutes: 15,
    autoOffboardEnabled: true,
    offboardedByIdpCount: 3,
    statusDetail: 'Connected',
    remediation: null,
    sources: [],
    directorySync: {
      enabled: true,
      lastSyncAt: '2026-12-27T03:00:00.000Z',
      syncIntervalMinutes: 15,
      autoOffboardEnabled: true,
      offboardedUsersCount: 3,
      identityConflictCount: 0,
    },
    multiIdpPolicies: {
      accountLinkingPolicy: 'verified_email',
      multiIdpConflictPolicy: 'source_priority',
      crossSourceOffboardPolicy: 'primary_authoritative',
    },
  } as unknown as IdpStatusSummary;

  it('replaces Total offboarded with Offboarded by IdP and sanitizes forceOffboard=true into Review & confirm override', () => {
    const rawWarning =
      'Safety circuit breaker paused auto-offboarding: 8 of 10 active IdP users (80%) would be offboarded from mapped groups (>25% threshold). Inspect directory configuration or pass forceOffboard=true.';

    expect(isCircuitBreakerPausedWarning(rawWarning)).toBe(true);
    expect(sanitizeCircuitBreakerWarning(rawWarning)).not.toContain('forceOffboard=true');

    const html = renderToStaticMarkup(
      wrap(
        createElement(SyncRulesCard, {
          status: sampleStatus,
          config: null,
          primarySource: null,
          hasExternalSource: true,
          canManageIdentity: true,
          offboardWarning: rawWarning,
          defaultOpen: true,
          onRefreshAll: async () => {},
          onAddSource: () => {},
          onReviewOverride: () => {},
        }),
      ),
    );

    expect(html).toContain('Offboarded by IdP');
    expect(html).not.toContain('Total offboarded');
    expect(html).not.toContain('forceOffboard=true');
    expect(html).toContain('btn-review-offboard-override');
    expect(html).toContain('Review &amp; confirm override');
  });

  it('renders circuit-breaker override checkbox, secondary team badges, and priority-tie warnings in SyncPreviewContent', () => {
    const previewResult: DetailedIdpSyncResult = {
      provider: 'entra_id',
      syncMode: 'directory_api_live',
      roleManagementMode: 'idp_group_mapped',
      dryRun: true,
      syncedAt: '2026-12-27T04:00:00.000Z',
      groupsDiscovered: 4,
      usersCreated: 0,
      usersUpdated: 0,
      usersOffboarded: 0,
      keysRevoked: 0,
      plannedCreates: 1,
      plannedUpdates: 1,
      plannedOffboards: 5,
      multiGroupMatches: 1,
      priorityTieWarnings: 1,
      offboardSkippedReason:
        'Safety circuit breaker paused auto-offboarding: 5 of 10 active IdP users (50%) would be offboarded (>25% threshold). Inspect directory configuration or pass forceOffboard=true.',
      plannedActions: [
        {
          email: 'matrix@acme.example',
          action: 'update',
          fromTeam: 'team-core',
          toTeam: 'team-core',
          fromRole: 'developer',
          toRole: 'developer',
          reason: 'Matched 2 groups with equal priority',
          matchedRuleCount: 2,
          hasAmbiguousTie: true,
          secondaryTeamIds: ['team-ml'],
        },
      ],
    } as DetailedIdpSyncResult;

    const teamName = (id: string) =>
      id === 'team-core' ? 'Core Platform' : id === 'team-ml' ? 'Applied ML' : id;

    const html = renderToStaticMarkup(
      createElement(SyncPreviewContent, {
        result: previewResult,
        teamName,
        canManageIdentity: true,
        overrideConfirmed: false,
        onOverrideConfirmedChange: () => {},
      }),
    );

    expect(html).toContain('checkbox-confirm-force-offboard');
    expect(html).toContain('Confirm safety pause override');
    expect(html).not.toContain('forceOffboard=true');
    expect(html).toContain('sync-preview-tie-warning');
    expect(html).toContain('Priority tie');
    expect(html).toContain('sync-preview-multigroup-summary');
    expect(html).toContain('+1 team');
    expect(html).toContain('Applied ML');

    const tableOnly = renderToStaticMarkup(
      createElement(PlannedActionsTable, {
        actions: previewResult.plannedActions ?? [],
        teamName,
      }),
    );
    expect(tableOnly).toContain('Priority tie');
    expect(tableOnly).toContain('Applied ML');
  });

  it('detects equal-priority ties across different teams in GroupRulesCard', () => {
    const mappings: IdpGroupMapping[] = [
      {
        mappingId: 'map-1',
        sourceId: 'src-entra',
        idpProvider: 'entra_id',
        idpGroupId: 'grp-core',
        idpGroupName: 'Eng Core',
        orgId: 'org-acme',
        buId: 'bu-eng',
        teamId: 'team-core',
        teamName: 'Core Platform',
        buName: 'Engineering',
        assignedRole: 'developer',
        priority: 10,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        mappingId: 'map-2',
        sourceId: 'src-entra',
        idpProvider: 'entra_id',
        idpGroupId: 'grp-ml',
        idpGroupName: 'Eng ML',
        orgId: 'org-acme',
        buId: 'bu-ai',
        teamId: 'team-ml',
        teamName: 'Applied ML',
        buName: 'AI Lab',
        assignedRole: 'developer',
        priority: 10,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        mappingId: 'map-3',
        sourceId: 'src-entra',
        idpProvider: 'entra_id',
        idpGroupId: 'grp-sec',
        idpGroupName: 'Security',
        orgId: 'org-acme',
        buId: 'bu-sec',
        teamId: 'team-sec',
        teamName: 'Security Ops',
        buName: 'Security',
        assignedRole: 'security_auditor',
        priority: 20,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    const tied = findPriorityTieMappingIds(mappings);
    expect(tied.has('map-1')).toBe(true);
    expect(tied.has('map-2')).toBe(true);
    expect(tied.has('map-3')).toBe(false);

    const html = renderToStaticMarkup(
      wrap(
        createElement(GroupRulesCard, {
          sources: [],
          primarySource: null,
          config: null,
          mappings,
          activeRoleMode: 'idp_group_mapped',
          primaryOrgId: 'org-acme',
          businessUnits: [],
          canManageIdentity: true,
          syncing: false,
          lastSyncResult: null,
          defaultOpen: true,
          onOpenPreview: () => {},
          onRunSync: async () => {},
          onRefreshAll: async () => {},
        }),
      ),
    );

    expect(html).toContain('group-rules-priority-tie-warning');
    expect(html).toContain('Priority tie across group rules');
  });

  it('displays statusSource, offboardedAt, secondary teams, and priority-tie warning in UserIdentitiesContent', () => {
    const user: UserNode = makePerson({
      userId: 'u-ident',
      displayName: 'Taylor Brooks',
      email: 'taylor@acme.example',
      userStatus: 'offboarded',
      statusSource: 'admin',
      offboardedAt: '2026-12-26T04:00:00.000Z',
      offboardedReason: 'Contract ended',
      secondaryTeamIds: ['team-ml'],
      memberships: [
        {
          membershipId: 'm-p',
          userId: 'u-ident',
          orgId: 'org-acme',
          buId: 'bu-eng',
          teamId: 'team-core',
          teamName: 'Core Platform',
          membershipType: 'primary',
          source: 'idp_group',
          idpMappingId: 'map-1',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          membershipId: 'm-s',
          userId: 'u-ident',
          orgId: 'org-acme',
          buId: 'bu-ai',
          teamId: 'team-ml',
          teamName: 'Applied ML',
          membershipType: 'secondary',
          source: 'idp_group',
          idpMappingId: 'map-2',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    });

    const html = renderToStaticMarkup(
      wrap(
        createElement(UserIdentitiesContent, {
          user,
          sources: [],
          allTeamsFlat: [
            { teamId: 'team-core', name: 'Core Platform', buId: 'bu-eng', buName: 'Engineering' },
            { teamId: 'team-ml', name: 'Applied ML', buId: 'bu-ai', buName: 'AI Lab' },
          ],
          canManageIdentity: true,
          hasAmbiguousTie: true,
          initialData: {
            userId: 'u-ident',
            authoritativeSourceId: null,
            identityConflict: false,
            identityConflictDetail: null,
            identities: [],
          },
          onChanged: async () => {},
        }),
      ),
    );

    expect(html).toContain('Manual');
    expect(html).toContain('Contract ended');
    expect(html).toContain('Matched 2 groups');
    expect(html).toContain('user-identities-priority-tie-warning');
    expect(html).toContain('user-identities-secondary-teams');
    expect(html).toContain('Applied ML');
  });
});
