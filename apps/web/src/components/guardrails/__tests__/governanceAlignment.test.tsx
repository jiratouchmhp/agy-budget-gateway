import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  getRoleCapabilities,
  type BudgetPolicy,
  type ModelCatalogEntry,
  type OpsCapabilities,
  type OpsSettings,
  type OrgNode,
  type UserRole,
} from '@agy/shared';
import { RouterProvider } from '../../../router';
import { SessionContext, type Session } from '../../../session';
import { ToastProvider } from '../../ToastProvider';
import { PolicyDrawer, type PolicyTarget } from '../../PolicyDrawer';
import { BudgetSafetyCard } from '../BudgetSafetyCard';
import { GuardrailsToolsView } from '../GuardrailsToolsView';
import { ProtectionCard } from '../ProtectionCard';
import { KeyPolicyCard } from '../SmallCards';

vi.mock('../../SlideOverDrawer', () => ({
  SlideOverDrawer: ({
    open,
    children,
    testId,
  }: {
    open: boolean;
    children?: ReactNode;
    testId?: string;
  }) => (open ? createElement('div', { 'data-testid': testId }, children) : null),
}));

vi.mock('../../../api/deepDive', () => ({
  getToolDeepDiveDiagnostics: vi.fn(async () => ({
    generatedAt: '2026-12-27T00:00:00Z',
    timezone: 'UTC',
    source: 'sql',
    range: '30d',
    month: null,
    sinceIso: '2026-11-27T00:00:00Z',
    scope: { scopeType: 'org', scopeId: 'org-1', scopeName: 'Acme Corp' },
    coverage: {
      totalActiveToolUsers: 0,
      gatewayWireUsers: 0,
      clientOtlpUsers: 0,
      otlpUserCoveragePct: 0,
      gatewayWireEvents: 0,
      clientOtlpEvents: 0,
      deduplicatedEvents: 0,
      coalesceOverlapPct: 0,
      bySurface: [],
    },
    mcpQuadrant: [],
    toolErrorCodes: [],
    retryLoops: [],
    schemaBloat: [],
    languageUsage: [],
    terminationReasons: [],
    modelToolMatrix: [],
  })),
}));

const noop = () => {};
const noopAsync = async () => {};

function makePolicy(overrides: Partial<BudgetPolicy> = {}): BudgetPolicy {
  return {
    policyId: 'pol-org-1',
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
    allowedMcpServers: ['github', 'bigquery'],
    blockedMcpServers: ['shell-exec'],
    blockedTools: ['delete_database'],
    maxToolSchemaEstTokens: 8000,
    maxInputTokensPerRequest: 120000,
    maxCostUsdPerRequest: 2.5,
    rpmLimit: 300,
    tpmLimit: 2000000,
    maxParallelRequests: 25,
    updatedBy: 'admin@example.com',
    updatedAt: '2026-12-27T00:00:00Z',
    ...overrides,
  };
}

function makeOrg(policyOverrides: Partial<BudgetPolicy> = {}): OrgNode {
  const policy = makePolicy(policyOverrides);
  return {
    orgId: 'org-acme',
    name: 'Acme Engineering',
    costCenter: 'CC-100',
    active: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    buCount: 1,
    teamCount: 1,
    userCount: 12,
    businessUnits: [],
    policy,
    monthlySpendUsd: 4200,
    monthlySpendMicroUsd: 4_200_000_000,
    inflightUsd: 0,
    baseLimitUsd: 25000,
    activeTopupUsd: 0,
    effectiveLimitUsd: 25000,
    topupExpiresAt: null,
    dailySpendUsd: 180,
    dailyLimitUsd: null,
    utilizationPct: 16.8,
    dailyUtilizationPct: null,
    status: 'healthy',
    requestCount: 1400,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    orgId: 'org-acme',
    modelArmorMode: 'enforce_mask',
    modelArmorTemplateId: 'projects/acme-ai/locations/us-central1/templates/default',
    failClosedOnRedisError: true,
    autoDowngradeEnabled: true,
    defaultDowngradeModelId: 'gemini-2.5-flash',
    defaultFallbackModelIds: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    defaultResetTimezone: 'UTC',
    topupAutoApproveMaxUsd: 50,
    topupBuAdminThresholdUsd: 500,
    topupOrgAdminThresholdUsd: 2000,
    runawayHourlyUsdThreshold: 50,
    runawayHourlyReqThreshold: 200,
    allowManagedVaultApiKeys: true,
    allowPrivateVpcEndpoints: false,
    allowedPrivateEndpointHosts: [],
    updatedAt: '2026-12-27T00:00:00Z',
    updatedBy: 'admin@example.com',
    ...overrides,
  } as OpsSettings;
}

function makeModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'google',
    tier: 'flash',
    deploymentBackend: 'vertex_maas',
    enabled: true,
    lifecycleStatus: 'active',
    inputUsdPer1m: 0.15,
    cachedInputUsdPer1m: 0.0375,
    outputUsdPer1m: 0.6,
    thinkingOutputUsdPer1m: 0.6,
    longContextThresholdTokens: 200000,
    longContextMultiplier: 2,
    fallbackModelIds: [],
    downgradeTargetModelId: null,
    allowedTeamIds: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
    ...overrides,
  } as ModelCatalogEntry;
}

function renderWithSession(
  node: ReactNode,
  role: UserRole = 'org_admin',
  modelGardenMaasOnly = false,
): string {
  const can = getRoleCapabilities(role);
  const capabilities = {
    authMode: 'oidc',
    seedMode: 'clean',
    enableGatewaySimulator: true,
    liveGatewayConnected: false,
    telemetrySource: 'sql',
    socViewerEnabled: true,
    billingExportConfigured: false,
    selfServeInviteRequired: false,
    onboardingCompleted: true,
    activeIdpProvider: 'generic_oidc',
    oidcSsoReady: true,
    oidcProviderLabel: 'SSO',
    unmappedUserPolicy: 'block',
    allowLocalSelfRegistration: false,
    bootstrapAdminRetired: true,
    modelGardenMaasOnly,
  } as unknown as OpsCapabilities;

  const session: Session = {
    capabilities,
    whoAmI: {
      authenticated: true,
      userId: 'usr-admin',
      email: 'admin@example.com',
      displayName: 'Admin User',
      role,
      orgId: 'org-acme',
      buId: null,
      teamId: null,
    } as unknown as Session['whoAmI'],
    health: null,
    authMethods: null,
    authMethod: 'oidc',
    localAuthEnabled: false,
    role,
    can,
    access: { role, canTestModels: true, modelGardenMaasOnly },
    userId: 'usr-admin',
    email: 'admin@example.com',
    teamId: null,
    buId: null,
    tree: { organizations: [makeOrg()] } as Session['tree'],
    treeError: null,
    reloadTree: noopAsync,
    inboxCounts: null,
    refreshInbox: noop,
    refresh: noopAsync,
    setupFinished: true,
    openSetup: null,
    restartSetup: null,
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { pathname: '/guardrails', search: '', hash: '' },
    history: { pushState: noop, replaceState: noop },
    addEventListener: noop,
    removeEventListener: noop,
  };
  try {
    return renderToStaticMarkup(
      createElement(
        RouterProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: session },
          createElement(ToastProvider, null, node),
        ),
      ),
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
}

describe('Governance IA alignment (Budgets, Models, Guardrails)', () => {
  it('BudgetSafetyCard shows read-only auto-downgrade summary and links to Models -> Routing & fallbacks', () => {
    const html = renderWithSession(
      createElement(BudgetSafetyCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
        org: makeOrg(),
        models: [
          makeModel({ modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }),
          makeModel({ modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', tier: 'pro' }),
        ],
      }),
    );

    expect(html).toContain('data-testid="budget-safety-card"');
    expect(html).toContain('data-testid="budget-safety-downgrade-summary"');
    expect(html).toContain('Gemini 2.5 Flash');
    expect(html).toContain('Manage in Models → Routing &amp; fallbacks');
    expect(html).toContain('href="/models/routing"');
    expect(html).not.toContain('data-testid="guardrails-downgrade-target"');
    expect(html).not.toContain('data-testid="toggle-auto-downgrade"');
  });

  it('ProtectionCard supports dynamic span=12 when SOC audit is unavailable', () => {
    const html = renderWithSession(
      createElement(ProtectionCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
        span: 12,
      }),
    );
    expect(html).toContain('data-span="12"');
  });

  it('KeyPolicyCard hides redundant Manage keys link when mounted inside ProviderKeys', () => {
    const html = renderWithSession(
      createElement(KeyPolicyCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: noop,
        onStale: noopAsync,
        hideManageLink: true,
        span: 12,
      }),
      'org_admin',
      false,
    );
    expect(html).toContain('data-testid="ops-external-vault-policy-card"');
    expect(html).toContain('data-span="12"');
    expect(html).not.toContain('Manage keys');
  });

  it('GuardrailsToolsView renders editable org MCP/tool & rate limits for org_admin and read-only view for bu_admin', () => {
    const adminHtml = renderWithSession(
      createElement(GuardrailsToolsView, { org: makeOrg(), canEdit: true }),
      'org_admin',
    );
    expect(adminHtml).toContain('data-testid="guardrails-tools-view"');
    expect(adminHtml).toContain('data-testid="org-max-tool-schema-tokens"');
    expect(adminHtml).toContain('data-testid="org-max-prompt-tokens"');
    expect(adminHtml).toContain('data-testid="org-max-single-request-usd"');
    expect(adminHtml).toContain('data-testid="org-rpm-limit"');
    expect(adminHtml).toContain('data-testid="org-tpm-limit"');
    expect(adminHtml).toContain('data-testid="org-max-parallel"');
    expect(adminHtml).toContain('shell-exec');
    expect(adminHtml).toContain('delete_database');
    expect(adminHtml).toContain('data-testid="efficacy-denied-tools-breakdown"');
    expect(adminHtml).toContain('href="/budgets"');

    const buHtml = renderWithSession(
      createElement(GuardrailsToolsView, { org: makeOrg(), canEdit: false }),
      'bu_admin',
    );
    expect(buHtml).toContain('shell-exec');
    expect(buHtml).toContain('delete_database');
    expect(buHtml).not.toContain('Save tool &amp; rate limits');
  });

  it('PolicyDrawer opens cleanly onto the Budget & thresholds tab with a 2-tab switch', () => {
    const target: PolicyTarget = {
      scopeType: 'team',
      scopeId: 'tm-1',
      scopeName: 'Payments Core',
      policy: makePolicy({ scopeType: 'team', scopeId: 'tm-1', monthlyUsdLimit: 2500 }),
      monthlySpendUsd: 900,
      activeTopupUsd: 0,
      parentLimitUsd: 10000,
    };
    const html = renderWithSession(
      createElement(PolicyDrawer, {
        target,
        models: [makeModel()],
        onClose: noop,
        onSaved: noop,
      }),
    );
    expect(html).toContain('data-testid="policy-drawer-tabs"');
    expect(html).toContain('Budget &amp; thresholds');
    expect(html).toContain('Models &amp; limits');
    expect(html).toContain('data-testid="policy-tab-panel-budget"');
    expect(html).not.toContain('data-testid="policy-tab-panel-models"');
  });

  it('removes Org/People CRUD from BudgetsPage/useBudgetMenus and points simulator/policy links to canonical routes', () => {
    const repoRoot = resolve(import.meta.dirname, '../../../../../..');
    const budgetsPageSrc = readFileSync(resolve(repoRoot, 'apps/web/src/pages/BudgetsPage.tsx'), 'utf8');
    expect(budgetsPageSrc).not.toContain('CreateEntityDrawer');
    expect(budgetsPageSrc).not.toContain('ScopeDeleteModal');
    expect(budgetsPageSrc).not.toContain('AssignMembersDrawer');
    expect(budgetsPageSrc).not.toContain('OrganizationStructureView');
    expect(budgetsPageSrc).not.toContain('Add business unit');
    expect(budgetsPageSrc).not.toContain('Add team');
    expect(budgetsPageSrc).toContain('budgets-org-selector');
    expect(budgetsPageSrc).toContain('BudgetUserCapsView');
    expect(budgetsPageSrc).toContain('BudgetPoliciesView');
    expect(budgetsPageSrc).toContain('AuditRequestsView');

    const menusSrc = readFileSync(
      resolve(repoRoot, 'apps/web/src/components/budgets/useBudgetMenus.ts'),
      'utf8',
    );
    expect(menusSrc).not.toContain('Edit details');
    expect(menusSrc).not.toContain('Assign members');
    expect(menusSrc).not.toContain('Delete business unit');
    expect(menusSrc).not.toContain('Delete team');
    expect(menusSrc).toContain('View user caps');

    for (const rel of [
      'apps/web/src/components/models/catalog/CatalogTable.tsx',
      'apps/web/src/components/models/catalog/ModelDrawer.tsx',
      'apps/web/src/components/models/catalog/CatalogCharts.tsx',
      'apps/web/src/pages/ModelsPage.tsx',
    ]) {
      const src = readFileSync(resolve(repoRoot, rel), 'utf8');
      expect(src, `${rel} must not link to legacy models/test`).not.toContain("view: 'test'");
    }

    const routingSrc = readFileSync(
      resolve(repoRoot, 'apps/web/src/components/models/ModelRoutingView.tsx'),
      'utf8',
    );
    expect(routingSrc).toContain("page: 'budgets', view: 'policies'");
    expect(routingSrc).not.toContain("to={{ page: 'guardrails' }}");
  });
});
