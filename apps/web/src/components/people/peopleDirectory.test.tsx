import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  BudgetPolicy,
  BusinessUnitNode,
  OrgNode,
  PaginatedUsersFacets,
  PaginatedUsersResponse,
  TeamNode,
} from '@agy/shared';

vi.mock('../../router', () => ({
  Link: ({
    children,
    className,
    to,
  }: {
    children?: ReactNode;
    className?: string;
    to?: { page: string; view?: string };
  }) =>
    createElement(
      'a',
      { className, href: to ? `/${to.page}${to.view ? `/${to.view}` : ''}` : '#' },
      children,
    ),
  useRoute: () => ({ navigate: vi.fn(), route: { page: 'people', view: null, params: {} }, setParams: vi.fn() }),
}));

vi.mock('../ToastProvider', () => ({
  useToast: () => ({ pushToast: vi.fn() }),
}));

vi.mock('../SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    title,
    subtitle,
    children,
    footer,
  }: {
    open: boolean;
    title: string;
    subtitle?: string;
    children?: ReactNode;
    footer?: ReactNode;
  }) =>
    open
      ? createElement(
          'div',
          { 'data-mock-drawer': title },
          createElement('h2', null, title),
          subtitle ? createElement('p', null, subtitle) : null,
          children,
          footer,
        )
      : null,
}));

import type { DirectoryPerson } from '../budgets/budgetsUtils';
import { CreateEntityDrawer } from '../CreateEntityDrawer';
import { UserIdentitiesDrawer } from '../identity/UserIdentitiesDrawer';
import { PeopleBulkBar } from './PeopleBulkBar';
import { PeopleCsvImportDialog } from './PeopleCsvImportDialog';
import { PeopleDirectoryCharts } from './PeopleDirectoryCharts';
import { parsePeopleFilters } from './peopleFilters';
import { PeopleTable, type ClientPosture } from './PeopleTable';
import { PeopleToolbar } from './PeopleToolbar';
import { PersonDrawer } from './PersonDrawer';

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-1',
    scopeType: 'user',
    scopeId: 'usr-1',
    monthlyUsdLimit: 250,
    monthlyUncapped: false,
    dailyUsdLimit: 25,
    alertPct1: 70,
    alertPct2: 85,
    downgradePct: 90,
    hardStopPct: 100,
    downgradeMap: {},
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    enforcementMode: 'enforce',
    updatedBy: null,
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makePerson(overrides: Partial<DirectoryPerson> = {}): DirectoryPerson {
  const policy = makePolicy();
  return {
    userId: 'usr-1',
    idpProvider: 'entra_id',
    idpSubject: 'entra:1',
    email: 'alex@acme.example',
    displayName: 'Alex Rivera',
    orgId: 'org-1',
    buId: 'bu-1',
    buName: 'Platform',
    teamId: 'tm-1',
    teamName: 'Core Runtime',
    role: 'developer',
    userStatus: 'active',
    mfaEnabled: true,
    activeKeyCount: 1,
    lastIdpSyncAt: '2026-12-20T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    policy,
    monthlySpendUsd: 88,
    monthlySpendMicroUsd: 88_000_000,
    inflightUsd: 0,
    baseLimitUsd: 250,
    activeTopupUsd: 0,
    effectiveLimitUsd: 250,
    topupExpiresAt: null,
    dailySpendUsd: 10,
    dailyLimitUsd: 25,
    utilizationPct: 88,
    dailyUtilizationPct: 40,
    status: 'alert',
    effectiveStatus: 'alert',
    requestCount: 120,
    downgradedCount: 0,
    blockedCount: 0,
    secondaryTeamIds: ['tm-2'],
    ...overrides,
  };
}

const sampleOrg: OrgNode = {
  orgId: 'org-1',
  name: 'Acme Engineering',
  costCenter: 'CC-CORP',
  active: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  buCount: 1,
  teamCount: 1,
  userCount: 10,
  policy: makePolicy({ scopeType: 'org', scopeId: 'org-1', monthlyUsdLimit: 10000 }),
  monthlySpendUsd: 500,
  monthlySpendMicroUsd: 500_000_000,
  inflightUsd: 0,
  baseLimitUsd: 10000,
  activeTopupUsd: 0,
  effectiveLimitUsd: 10000,
  topupExpiresAt: null,
  dailySpendUsd: 0,
  dailyLimitUsd: null,
  utilizationPct: 5,
  dailyUtilizationPct: null,
  status: 'healthy',
  requestCount: 100,
  downgradedCount: 0,
  blockedCount: 0,
  businessUnits: [
    {
      buId: 'bu-1',
      orgId: 'org-1',
      name: 'Platform',
      costCenter: 'CC-PLAT',
      buAdminEmail: 'admin@acme.example',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      teamCount: 1,
      userCount: 10,
      policy: makePolicy({ scopeType: 'bu', scopeId: 'bu-1', monthlyUsdLimit: 5000 }),
      monthlySpendUsd: 500,
      monthlySpendMicroUsd: 500_000_000,
      inflightUsd: 0,
      baseLimitUsd: 5000,
      activeTopupUsd: 0,
      effectiveLimitUsd: 5000,
      topupExpiresAt: null,
      dailySpendUsd: 0,
      dailyLimitUsd: null,
      utilizationPct: 10,
      dailyUtilizationPct: null,
      status: 'healthy',
      requestCount: 100,
      downgradedCount: 0,
      blockedCount: 0,
      teams: [
        {
          teamId: 'tm-1',
          buId: 'bu-1',
          orgId: 'org-1',
          name: 'Core Runtime',
          managerEmail: 'mgr@acme.example',
          litellmTeamId: null,
          expiresAt: null,
          active: true,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-12-01T00:00:00Z',
          userCount: 10,
          users: [],
          policy: makePolicy({ scopeType: 'team', scopeId: 'tm-1', monthlyUsdLimit: 2000 }),
          monthlySpendUsd: 500,
          monthlySpendMicroUsd: 500_000_000,
          inflightUsd: 0,
          baseLimitUsd: 2000,
          activeTopupUsd: 0,
          effectiveLimitUsd: 2000,
          topupExpiresAt: null,
          dailySpendUsd: 0,
          dailyLimitUsd: null,
          utilizationPct: 25,
          dailyUtilizationPct: null,
          status: 'healthy',
          requestCount: 100,
          downgradedCount: 0,
          blockedCount: 0,
        } satisfies TeamNode,
      ],
    } satisfies BusinessUnitNode,
  ],
};

describe('People Directory & Lifecycle components', () => {
  const facets: PaginatedUsersFacets = {
    total: 20,
    active: 16,
    suspended: 2,
    offboarded: 2,
    healthy: 15,
    alert: 1,
    downgraded: 0,
    blocked: 0,
    conflictCount: 2,
    mfaEnrolledCount: 14,
    byRole: { developer: 15, team_manager: 3, org_admin: 2 },
    byProvider: { entra_id: 14, gcp_cloud_identity: 4, local: 2 },
    byBu: [
      { buId: 'bu-1', buName: 'Platform', activeCount: 10, totalCount: 12 },
      { buId: 'bu-2', buName: 'Finance', activeCount: 6, totalCount: 8 },
    ],
  };

  it('renders PeopleDirectoryCharts with status donut, BU bars, conflict pill, and roles/sources toggle', () => {
    const html = renderToStaticMarkup(
      createElement(PeopleDirectoryCharts, {
        facets,
        filters: parsePeopleFilters({}),
        buScoped: false,
        units: [{ id: 'bu-1', label: 'Platform', userCount: 12 }],
        teams: [{ id: 'tm-1', label: 'Core Runtime', userCount: 12 }],
        selectedUnitId: '',
        selectedTeamId: '',
        onSelectStatus: vi.fn(),
        onSelectUnit: vi.fn(),
        onSelectTeam: vi.fn(),
        onSelectRole: vi.fn(),
        onSelectSource: vi.fn(),
      }),
    );

    expect(html).toContain('Directory status');
    expect(html).toContain('people-chart-conflict-pill');
    expect(html).toContain('Sign-in conflicts');
    expect(html).toContain('People by business unit');
    expect(html).toContain('people-chart-bu-bu-1');
    expect(html).toContain('Roles &amp; sign-in sources');
    expect(html).toContain('people-chart-dimension-toggle');
    expect(html).toContain('Two-step verification (2FA)');
    expect(html).toContain('70%');
  });

  it('renders PeopleToolbar with sign-in source filter, directory pills, Name (A-Z) default, and zero budget filters', () => {
    const response = {
      billingMonth: '2026-12',
      generatedAt: '2026-12-27T05:00:00Z',
      items: [],
      total: 20,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      facets,
    } as PaginatedUsersResponse;

    const html = renderToStaticMarkup(
      createElement(PeopleToolbar, {
        filters: parsePeopleFilters({}),
        setParams: vi.fn(),
        units: [{ id: 'bu-1', label: 'Platform' }],
        teams: [{ id: 'tm-1', label: 'Core Runtime' }],
        sources: [
          { id: 'entra_id', label: 'Microsoft Entra ID' },
          { id: 'standalone_local', label: 'Local accounts' },
        ],
        unitId: '',
        teamId: '',
        fixedUnit: false,
        data: response,
        filtered: false,
        onClear: vi.fn(),
        actions: null,
      }),
    );

    expect(html).toContain('people-source-filter');
    expect(html).toContain('All sign-in sources');
    expect(html).toContain('Microsoft Entra ID');
    expect(html).toContain('people-active-chip');
    expect(html).toContain('people-suspended-chip');
    expect(html).toContain('people-offboarded-chip');
    expect(html).toContain('people-conflict-chip');
    expect(html).toContain('Name (A–Z)');
    expect(html).toContain('Recently offboarded');
    expect(html).not.toContain('Dormant');
    expect(html).not.toContain('Near limit');
    expect(html).not.toContain('Highest spend');
  });

  it('renders PeopleTable with directory columns, Edit button, sign-in/devices, and zero budget status chips', () => {
    const activePerson = makePerson({
      userId: 'u-1',
      displayName: 'Alex Rivera',
      identityConflict: true,
    });
    const html = renderToStaticMarkup(
      createElement(PeopleTable, {
        people: [activePerson],
        postureByUserId: new Map<string, ClientPosture>([['u-1', 'device']]),
        teamNameById: new Map([['tm-2', 'AI Research']]),
        sort: 'name_asc',
        onSort: vi.fn(),
        actions: () => ({
          onEdit: vi.fn(),
          items: [],
        }),
      }),
    );

    expect(html).toContain('Organization');
    expect(html).toContain('Sign-in &amp; devices');
    expect(html).toContain('people-name-btn-u-1');
    expect(html).toContain('btn-edit-user-u-1');
    expect(html).toContain('>Edit<');
    expect(html).toContain('Microsoft Entra ID');
    expect(html).toContain('2FA');
    expect(html).toContain('Device proof');
    expect(html).toContain('Sign-in conflict');
    expect(html).toContain('+1 team');

    // Verify FinOps columns and budget cap status chips are gone
    expect(html).not.toContain('Personal cap');
    expect(html).not.toContain('Daily trend');
    expect(html).not.toContain('Edit cap');
    expect(html).not.toContain('Near limit');
    expect(html).not.toContain('/costs?scopeType=user');
  });

  it('renders PeopleBulkBar without Set cap', () => {
    const html = renderToStaticMarkup(
      createElement(PeopleBulkBar, {
        count: 3,
        inactiveCount: 1,
        busy: false,
        isOrgAdmin: true,
        canManageUsers: true,
        units: [],
        onAssign: async () => {},
        onStatus: vi.fn(),
        onRestore: vi.fn(),
        onClear: vi.fn(),
      }),
    );

    expect(html).toContain('Move to team…');
    expect(html).toContain('Change role…');
    expect(html).toContain('Restore selected');
    expect(html).toContain('Suspend');
    expect(html).toContain('Offboard selected');
    expect(html).not.toContain('bulk-set-cap-btn');
    expect(html).not.toContain('Set cap');
  });

  it('renders PersonDrawer and CreateEntityDrawer (user) with inherited defaults and zero hardcoded $250/$35 caps', () => {
    const newPersonHtml = renderToStaticMarkup(
      createElement(PersonDrawer, {
        state: { kind: 'user', defaultOrgId: 'org-1', defaultBuId: 'bu-1', defaultTeamId: 'tm-1' },
        organizations: [sampleOrg],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(newPersonHtml).toContain('Follows team or company default allowance — customize in Budgets.');
    expect(newPersonHtml).not.toContain('Starting budget cap');
    expect(newPersonHtml).not.toContain('Daily cap (USD)');

    const editPersonHtml = renderToStaticMarkup(
      createElement(PersonDrawer, {
        state: { kind: 'edit-user', user: makePerson() },
        organizations: [sampleOrg],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        currentUserId: 'usr-admin',
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(editPersonHtml).toContain('person-drawer-profile-header');
    expect(editPersonHtml).toContain('Danger zone');
    expect(editPersonHtml).not.toContain('this month');

    const legacyCreateHtml = renderToStaticMarkup(
      createElement(CreateEntityDrawer, {
        state: { kind: 'user', defaultOrgId: 'org-1', defaultBuId: 'bu-1', defaultTeamId: 'tm-1' },
        organizations: [sampleOrg],
        actorRole: 'org_admin',
        isOrgAdmin: true,
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(legacyCreateHtml).toContain('Follows team or company default allowance — customize in Budgets.');
    expect(legacyCreateHtml).not.toContain('value="250"');
    expect(legacyCreateHtml).not.toContain('value="35"');
  });

  it('removes FinOps spend summary and Daily limit from UserIdentitiesDrawer and notes optional caps in CSV import', () => {
    const identitiesHtml = renderToStaticMarkup(
      createElement(UserIdentitiesDrawer, {
        user: makePerson(),
        sources: [],
        allTeamsFlat: [{ teamId: 'tm-1', name: 'Core Runtime', buId: 'bu-1', buName: 'Platform' }],
        canManageIdentity: true,
        onClose: vi.fn(),
        onChanged: async () => {},
      }),
    );
    expect(identitiesHtml).toContain('Linked sign-in accounts and directory status');
    expect(identitiesHtml).toContain('Two-step verification (2FA)');
    expect(identitiesHtml).not.toContain('Daily limit');
    expect(identitiesHtml).not.toContain('Monthly spend');

    const csvHtml = renderToStaticMarkup(
      createElement(PeopleCsvImportDialog, {
        open: true,
        sampleTeamId: 'tm-1',
        onClose: vi.fn(),
        onImported: vi.fn(),
      }),
    );
    expect(csvHtml).toContain('csv-optional-caps-note');
    expect(csvHtml).toContain('inherit your company or team default allowance');
  });
});
