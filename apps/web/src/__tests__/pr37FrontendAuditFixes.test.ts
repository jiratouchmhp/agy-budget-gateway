import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, afterEach } from 'vitest';
import type { ModelCatalogEntry, UserRole, WhatIfBaseline } from '@agy/shared';
import { buildBudgetAlertsExportCsvUrl, buildTopUpsExportCsvUrl } from '../api/client';
import { canRevokeForTargetRole } from '../components/access/controls';
import {
  computeRebalanceHeadroomUsd,
  validateRebalanceAmount,
} from '../components/budgets/RebalanceBudgetDialog';
import {
  buildProviderFilterOptions,
  formatMoneyRequest,
  parseProviderFilter,
} from '../components/costs/costsUtils';
import { manualSetup, userConfig } from '../components/me/connect/legacySetup';
import { shouldShowProviderKeyAlerts } from '../components/models/catalog/CatalogNotices';
import {
  EnableModelGardenDialog,
  evaluateEnablementSubmitState,
} from '../components/models/EnableModelGardenDialog';
import { TEST_PRESETS } from '../components/models/test/presets';
import { visibleWizardSteps } from '../components/models/wizard/WizardHeader';
import { firstPlan, pickDefaultEconomyTargetId } from '../components/savings/plan';
import { resolveCurrencySelection } from '../components/settings/SettingsGeneralView';
import { whyNoTopUp } from '../components/topup/whyNot';
import { SearchableSelect } from '../components/ui/SearchableSelect';
import { PORTAL_COPY } from '../i18n/portalCopy';
import { filterHealthComponentsForPosture } from '../pages/SystemHealthPage';
import {
  allowedViews,
  normalizeRoute,
  resolveActiveView,
  resolveAllowedRoute,
  type AccessContext,
  type PageId,
} from '../routes';
import { SessionContext, type Session } from '../session';
import { ToastProvider } from '../components/ToastProvider';
import { setActiveDisplayCurrency } from '../utils/format';

afterEach(() => {
  setActiveDisplayCurrency('USD', 1);
});

describe('PR37 RBAC mount-race elimination & role-gating', () => {
  const multiViewPages: PageId[] = ['access', 'audit', 'models', 'costs', 'settings'];
  const roles: UserRole[] = [
    'org_admin',
    'bu_admin',
    'team_manager',
    'finops_viewer',
    'security_auditor',
  ];

  it('intersects default route views with role-allowed views synchronously (0 forbidden views)', () => {
    for (const role of roles) {
      const ctx: AccessContext = {
        role,
        canTestModels: true,
        modelGardenMaasOnly: true,
      };
      for (const page of multiViewPages) {
        const views = allowedViews(page, ctx);
        const rawDefaultRoute = normalizeRoute({ page });
        const resolved = resolveActiveView(rawDefaultRoute, views);
        if (views.length > 0) {
          expect(views.some((v) => v.id === resolved)).toBe(true);
        } else {
          expect(resolved).toBe('');
        }
      }
    }

    // Specific mount-race regression checks from audit:
    const tmCtx: AccessContext = { role: 'team_manager', canTestModels: true, modelGardenMaasOnly: true };
    expect(
      resolveActiveView(normalizeRoute({ page: 'access' }), allowedViews('access', tmCtx)),
    ).toBe('roles');
    expect(
      resolveActiveView(normalizeRoute({ page: 'audit' }), allowedViews('audit', tmCtx)),
    ).toBe('alerts');

    const viewerCtx: AccessContext = { role: 'finops_viewer', canTestModels: true, modelGardenMaasOnly: true };
    expect(
      resolveActiveView(normalizeRoute({ page: 'access' }), allowedViews('access', viewerCtx)),
    ).toBe('roles');
    expect(
      resolveActiveView(normalizeRoute({ page: 'audit' }), allowedViews('audit', viewerCtx)),
    ).toBe('alerts');

    const auditorCtx: AccessContext = { role: 'security_auditor', canTestModels: true, modelGardenMaasOnly: true };
    expect(
      resolveActiveView(normalizeRoute({ page: 'access' }), allowedViews('access', auditorCtx)),
    ).toBe('roles');
    expect(
      resolveActiveView(normalizeRoute({ page: 'audit' }), allowedViews('audit', auditorCtx)),
    ).toBe('security');
    expect(
      resolveActiveView(normalizeRoute({ page: 'guardrails', view: 'tools' }), allowedViews('guardrails', auditorCtx)),
    ).toBe('protection');
  });

  it('enforces role hierarchy on device and key revoke buttons', () => {
    expect(canRevokeForTargetRole('org_admin', 'org_admin')).toBe(true);
    expect(canRevokeForTargetRole('org_admin', 'bu_admin')).toBe(true);
    expect(canRevokeForTargetRole('bu_admin', 'org_admin')).toBe(false);
    expect(canRevokeForTargetRole('bu_admin', 'bu_admin')).toBe(true);
    expect(canRevokeForTargetRole('bu_admin', 'developer')).toBe(true);
    expect(canRevokeForTargetRole('team_manager', 'org_admin')).toBe(false);
    expect(canRevokeForTargetRole('team_manager', 'bu_admin')).toBe(false);
    expect(canRevokeForTargetRole('team_manager', 'team_manager')).toBe(true);
    expect(canRevokeForTargetRole('team_manager', 'developer')).toBe(true);
    expect(canRevokeForTargetRole('finops_viewer', 'developer')).toBe(false);
    expect(canRevokeForTargetRole('security_auditor', 'developer')).toBe(false);
    expect(canRevokeForTargetRole('developer', 'developer')).toBe(false);
  });

  it('blocks TopUp submission for security_auditor alongside finops_viewer', () => {
    const target = {
      mode: 'request' as const,
      scopeType: 'user' as const,
      scopeId: 'u-1',
      scopeName: 'Auditor User',
      requesterUserId: 'u-1',
    };
    const t = PORTAL_COPY.en.topUp;
    expect(
      whyNoTopUp(target, { role: 'security_auditor', userId: 'u-1', buId: 'bu-1' }, t),
    ).toBe(t.blockViewer);
    expect(
      whyNoTopUp(target, { role: 'finops_viewer', userId: 'u-1', buId: 'bu-1' }, t),
    ).toBe(t.blockViewer);
    expect(
      whyNoTopUp(target, { role: 'developer', userId: 'u-1', buId: 'bu-1' }, t),
    ).toBeNull();
  });
});

describe('PR37 modelGardenMaasOnly closure', () => {
  it('hides Provider keys in AccessContext/router, SystemHealth, CatalogNotices, and StepRail', () => {
    const maasCtx: AccessContext = {
      role: 'org_admin',
      canTestModels: true,
      modelGardenMaasOnly: true,
    };
    expect(allowedViews('models', maasCtx).map((v) => v.id)).not.toContain('credentials');
    expect(
      resolveAllowedRoute(normalizeRoute({ page: 'models', view: 'credentials' }), maasCtx),
    ).toEqual(normalizeRoute({ page: 'models' }));

    const components = [
      { id: 'postgres', status: 'healthy' },
      { id: 'gateway', status: 'healthy' },
      { id: 'provider_credentials', status: 'degraded' },
    ];
    expect(filterHealthComponentsForPosture(components, true).map((c) => c.id)).toEqual([
      'postgres',
      'gateway',
    ]);
    expect(filterHealthComponentsForPosture(components, false).map((c) => c.id)).toContain(
      'provider_credentials',
    );

    expect(
      shouldShowProviderKeyAlerts({ modelGardenMaasOnly: true, canManageModelsAndVault: true }),
    ).toBe(false);
    expect(
      shouldShowProviderKeyAlerts({ modelGardenMaasOnly: false, canManageModelsAndVault: false }),
    ).toBe(false);
    expect(
      shouldShowProviderKeyAlerts({ modelGardenMaasOnly: false, canManageModelsAndVault: true }),
    ).toBe(true);

    // 4-step wizard rail when Step 1 (Source) is skipped
    const maasSteps = visibleWizardSteps(2);
    expect(maasSteps).toHaveLength(4);
    expect(maasSteps.map((s) => s.step)).toEqual([2, 3, 4, 5]);
    expect(visibleWizardSteps(1)).toHaveLength(5);
  });
});

describe('PR37 EnableModelGardenDialog fallback, Unknown status chip & publisher copy', () => {
  it('shows Console + CLI fallback when 0 automated steps apply for non-enabled third-party models', () => {
    const manualFallback = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: false,
      enableDataSharing: false,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: null,
      effectiveEnablementStatus: 'unknown',
    });
    expect(manualFallback.selectedStepCount).toBe(0);
    expect(manualFallback.canSubmit).toBe(false);
    expect(manualFallback.showConsoleFallback).toBe(true);

    const alreadyEnabled = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: false,
      enableDataSharing: false,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: null,
      effectiveEnablementStatus: 'enabled',
    });
    expect(alreadyEnabled.showConsoleFallback).toBe(false);
  });

  it('renders neutral Unknown chip when partnerServiceEnabled is null/undefined and avoids hardcoded Anthropic copy for other publishers', () => {
    const fakeSession = {
      capabilities: {
        gcpProjectId: 'demo-project',
        canEnableModelGardenModels: true,
        modelGardenMaasOnly: true,
      },
    } as unknown as Session;

    const html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: fakeSession },
          createElement(EnableModelGardenDialog, {
            open: true,
            target: {
              publisher: 'mistralai',
              provider: 'mistral',
              modelSlug: 'mistral-large-2512',
              displayName: 'Mistral Large',
              location: 'us-central1',
              projectId: 'demo-project',
              partnerServiceName: 'mistral.cloudpartnerservices.goog',
              gcpEnablementStatus: 'unknown',
            },
            onClose: () => {},
          }),
        ),
      ),
    );
    expect(html).toContain('Unknown');
    expect(html).not.toContain('>Disabled<');
    expect(html).toContain('enable-mg-console-fallback');
    expect(html).toContain('Open in Vertex AI Model Garden');
    expect(html).not.toContain('with Anthropic under Vertex AI');
  });
});

describe('PR37 Settings FX reset, Rebalance base-cap headroom, dynamic providers & economy models', () => {
  it('resets exchange rate when switching between two different non-USD currencies (THB 35 -> SGD 1.34)', () => {
    expect(resolveCurrencySelection({ currency: 'THB', rate: '35' }, 'SGD')).toEqual({
      currency: 'SGD',
      rate: '1.34',
    });
    expect(resolveCurrencySelection({ currency: 'THB', rate: '35' }, 'JPY')).toEqual({
      currency: 'JPY',
      rate: '150',
    });
    expect(resolveCurrencySelection({ currency: 'THB', rate: '35' }, 'USD')).toEqual({
      currency: 'USD',
      rate: '1',
    });
    // Keeps custom rate only when staying on the same non-USD currency
    expect(resolveCurrencySelection({ currency: 'THB', rate: '34.75' }, 'THB')).toEqual({
      currency: 'THB',
      rate: '34.75',
    });
  });

  it('computes and validates rebalance headroom strictly against base monthlyUsdLimit', () => {
    // Base limit $1,000, temporary top-up +$500 (effective $1,500), spend $800 -> base headroom is strictly $200
    const baseHeadroom = computeRebalanceHeadroomUsd(1000, 800);
    expect(baseHeadroom).toBe(200);
    expect(
      validateRebalanceAmount(250, { limitUsd: 1000, usedUsd: 800, leftUsd: baseHeadroom }),
    ).toContain('base monthly cap headroom');
    expect(
      validateRebalanceAmount(200, { limitUsd: 1000, usedUsd: 800, leftUsd: baseHeadroom }),
    ).toBeNull();
  });

  it('builds dynamic provider filter options covering all Model Garden MaaS publishers + active catalog', () => {
    const options = buildProviderFilterOptions([
      { provider: 'deepseek' } as ModelCatalogEntry,
      { provider: 'zai' } as ModelCatalogEntry,
      { provider: 'meta' } as ModelCatalogEntry,
    ]);
    const ids = options.map((o) => o.id);
    expect(ids[0]).toBe('all');
    expect(ids).toEqual(
      expect.arrayContaining([
        'google',
        'anthropic',
        'openai',
        'xai',
        'meta',
        'deepseek',
        'mistral',
        'qwen',
        'ai21',
        'zai',
      ]),
    );
    expect(parseProviderFilter('deepseek')).toBe('deepseek');
    expect(parseProviderFilter('zai')).toBe('zai');
    expect(parseProviderFilter('invalid/slug!')).toBe('all');
  });

  it('preserves sub-cent precision for local currencies in formatMoneyRequest', () => {
    setActiveDisplayCurrency('SGD', 1.34);
    expect(formatMoneyRequest(0.002)).toBe('S$0.0027');
    setActiveDisplayCurrency('JPY', 150);
    expect(formatMoneyRequest(0.0005)).toBe('¥0.0750');
    setActiveDisplayCurrency('USD', 1);
    expect(formatMoneyRequest(0)).toBe('$0');
    expect(formatMoneyRequest(0.00001)).toBe('under $0.0001');
  });

  it('picks cheapest economy model dynamically without hardcoded gemini-4-hydrogen/gemini-4-neon IDs', () => {
    const baseline: WhatIfBaseline = {
      periodDays: 30,
      monthlyMultiplier: 1,
      currentMonthlyRunRateUsd: 5000,
      currentCacheHitRatePct: 45,
      currentThinkingCostUsd: 500,
      currentFrontierUsd: 3000,
      activeUsersCount: 25,
      activeUserMonthlySpendsUsd: [200, 150],
      models: [],
      targetEconomyModels: [
        {
          modelId: 'custom-flash-mid',
          displayName: 'Custom Flash Mid',
          inputUsdPer1m: 0.5,
          cachedInputUsdPer1m: 0.05,
          outputUsdPer1m: 2.0,
          thinkingOutputUsdPer1m: 2.0,
        },
        {
          modelId: 'custom-economy-lite',
          displayName: 'Custom Economy Lite',
          inputUsdPer1m: 0.1,
          cachedInputUsdPer1m: 0.01,
          outputUsdPer1m: 0.4,
          thinkingOutputUsdPer1m: 0.4,
        },
      ],
    };
    expect(pickDefaultEconomyTargetId(baseline)).toBe('custom-economy-lite');
    expect(firstPlan(baseline).targetModelId).toBe('custom-economy-lite');

    // Legacy setup never fabricates hardcoded model IDs when allowed models are empty
    const cfg = userConfig({ gatewayUrl: 'https://gateway.example.com', apiKey: 'sk-test', models: [] });
    expect(cfg.models.defaultModelId).toBeNull();
    expect(cfg.models.list).toEqual([]);
    const setup = manualSetup({ gatewayUrl: 'https://gateway.example.com', apiKey: 'sk-test', models: [] });
    expect(setup.jetbrains.code).not.toContain('gemini-4-hydrogen');

    // ModelTest presets use dynamic tiers instead of hardcoded model IDs
    expect(TEST_PRESETS.some((p) => p.recommendedTier === 'economy')).toBe(true);
    expect(TEST_PRESETS.some((p) => p.recommendedTier === 'pro')).toBe(true);
  });

  it('renders SearchableSelect cleanly with accessible combobox semantics', () => {
    const html = renderToStaticMarkup(
      createElement(SearchableSelect, {
        id: 'team-picker',
        testId: 'team-picker',
        ariaLabel: 'Team',
        value: 'team-2',
        onChange: () => {},
        options: [
          { value: 'team-1', label: 'Core Engineering', hint: 'Platform' },
          { value: 'team-2', label: 'Payments', hint: 'FinTech' },
        ],
      }),
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Payments');
  });

  it('aligns top-up & budget-alert export URLs and renders a single EnableModelGardenDialog in ModelEditForm', () => {
    expect(
      buildTopUpsExportCsvUrl({ status: 'pending', search: 'alice', day: '2026-12-24' }),
    ).toBe('/api/v1/topups/export.csv?status=pending&search=alice&day=2026-12-24');
    expect(
      buildBudgetAlertsExportCsvUrl({ acknowledged: false, search: 'Platform' }),
    ).toBe('/api/v1/logs/alerts/export.csv?search=Platform&acknowledged=false');

    const editFormSource = readFileSync(
      resolve(import.meta.dirname, '../components/models/catalog/ModelEditForm.tsx'),
      'utf8',
    );
    const dialogMountCount = (editFormSource.match(/<EnableModelGardenDialog\b/g) ?? []).length;
    expect(dialogMountCount).toBe(1);
  });
});
