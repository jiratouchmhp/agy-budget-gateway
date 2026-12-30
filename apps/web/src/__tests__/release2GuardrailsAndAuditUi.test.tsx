import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPS_SETTINGS,
  getRoleCapabilities,
  type OpsCapabilities,
  type OpsSettings,
  type SocAuditEvent,
  type UserRole,
} from '@agy/shared';
import {
  exportSocAuditUrl,
  getSocLogDetail,
  getSocLogsPage,
  updateSocTriage,
  type ModelArmorTemplateInspection,
} from '../api/client';
import {
  AuditSecurityView,
  FindingRow,
  buildBuFindingMatrix,
  computeSocTriageMetrics,
} from '../components/audit/AuditSecurityView';
import { SecurityFindingOriginNotice } from '../components/audit/SecurityFindingDrawer';
import { auditOriginBadges, isSyntheticAuditEvent } from '../components/audit/securityText';
import {
  ModelArmorFiltersCard,
  isModelArmorLiveVerified,
} from '../components/guardrails/ModelArmorFiltersCard';
import { ProtectionCard } from '../components/guardrails/ProtectionCard';
import {
  SIMULATOR_TEST_LABEL_NOTE,
  simulatorTestLabelNote,
} from '../components/models/test/useModelTest';
import { ToastProvider } from '../components/ToastProvider';
import { GuardrailsPage, resolveGuardrailsPosture } from '../pages/GuardrailsPage';
import {
  getIncompleteSignInReason,
  isSignInStepComplete,
} from '../pages/OnboardingWizardPage';
import { RouterProvider } from '../router';
import { SessionContext, type Session } from '../session';

const originalWindow = (globalThis as { window?: unknown }).window;
const originalFetch = globalThis.fetch;

function installWindow(pathname = '/guardrails', search = '') {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname, search, hash: '', origin: 'https://portal.acme.example' },
      addEventListener: () => {},
      removeEventListener: () => {},
      history: { pushState: () => {}, replaceState: () => {} },
    },
  });
}

beforeEach(() => {
  installWindow();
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
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeSettings(overrides: Partial<OpsSettings> = {}): OpsSettings {
  return {
    ...DEFAULT_OPS_SETTINGS,
    modelArmorMode: 'enforce_mask',
    modelArmorTemplateId: 'projects/acme-prod/locations/us-central1/templates/default',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeInspection(
  overrides: Partial<ModelArmorTemplateInspection> = {},
): ModelArmorTemplateInspection {
  return {
    status: 'live',
    liveVerified: true,
    reason: null,
    templateId: 'default',
    location: 'us-central1',
    latencyMs: 24,
    checkedAt: '2026-12-30T00:00:00.000Z',
    piAndJailbreak: { enabled: true, confidenceLevel: 'MEDIUM_AND_ABOVE' },
    sdp: {
      mode: 'inline_mask',
      inspectTemplate: null,
      deidentifyTemplate: null,
      infoTypes: ['US_SSN'],
      infoTypesSource: 'observed',
    },
    raiFilters: [
      { category: 'HATE_SPEECH', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'HARASSMENT', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'DANGEROUS', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
      { category: 'SEXUALLY_EXPLICIT', threshold: 'MEDIUM_AND_ABOVE', enabled: true },
    ],
    maliciousUris: { enabled: true, regionSupported: true },
    csam: { enabled: true },
    ...overrides,
  };
}

function makeSocEvent(overrides: Partial<SocAuditEvent> = {}): SocAuditEvent {
  return {
    auditId: 'soc-100',
    requestId: 'req-100',
    traceId: 'trace-100',
    eventTs: '2026-12-30T05:15:00.000Z',
    userEmail: 'david@acme.example',
    userName: 'David Chen',
    buId: 'bu-core',
    teamId: 'team-platform',
    servedModel: 'gemini-2.5-flash',
    modelArmorVerdict: 'BLOCKED',
    detectedFindings: ['PROMPT_INJECTION'],
    redactedPromptJson: '',
    redactedResponseText: '',
    clientIpHash: null,
    triage: null,
    ...overrides,
  };
}

function makeSession(role: UserRole = 'org_admin'): Session {
  const capabilities: OpsCapabilities = {
    authMode: 'oidc_sso',
    seedMode: 'bootstrap',
    enableGatewaySimulator: true,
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
    role,
    can: getRoleCapabilities(role),
    access: {
      role,
      canTestModels: true,
      modelGardenMaasOnly: true,
      allowPhase1StaticKeys: false,
      activePhase1KeyCount: 0,
    },
    userId: 'usr-admin',
    email: 'admin@acme.example',
    teamId: 'team-platform',
    buId: 'bu-core',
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

function renderWithProviders(
  element: ReactElement,
  role: UserRole = 'org_admin',
  pathname = '/guardrails',
  search = '',
): string {
  installWindow(pathname, search);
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

describe('Release 2 Item #48 (wa4): Guardrails live-check status, ProtectionCard toggle, and onboarding validation', () => {
  it('shows green Mask and block active only when live Model Armor check passes for a configured template', () => {
    const live = resolveGuardrailsPosture({
      mode: 'enforce_mask',
      templateInspection: makeInspection({ status: 'live', liveVerified: true, templateId: 'default' }),
    });
    expect(live.tone).toBe('good');
    expect(live.title).toBe('Mask and block active');
    expect(live.detail).toContain('us-central1');
    expect(live.detail).toContain('5 of 5 filters enabled');

    expect(isModelArmorLiveVerified(makeInspection({ status: 'live', liveVerified: true }))).toBe(true);
    expect(isModelArmorLiveVerified(makeInspection({ status: 'live', liveVerified: false }))).toBe(false);
    expect(isModelArmorLiveVerified(makeInspection({ status: 'live', liveVerified: true, templateId: '' }))).toBe(false);
    expect(isModelArmorLiveVerified(null)).toBe(false);
  });

  it('shows amber warning with exact API reason for unconfigured, missing template, disabled API, access missing, and local_dev states', () => {
    const cases: Array<{
      inspection: ModelArmorTemplateInspection;
      expectedTitle: string;
      expectedReason: string;
    }> = [
      {
        inspection: makeInspection({
          status: 'unconfigured',
          liveVerified: false,
          templateId: null,
          reason: 'No Model Armor template is configured yet.',
          note: 'No Model Armor template is configured yet.',
        }),
        expectedTitle: 'Model Armor not set up',
        expectedReason: 'No Model Armor template is configured yet.',
      },
      {
        inspection: makeInspection({
          status: 'unconfigured',
          liveVerified: false,
          templateId: 'missing-tpl',
          reason: "Model Armor template 'missing-tpl' was not found in us-central1.",
        }),
        expectedTitle: 'Mask and block not active',
        expectedReason: "Model Armor template 'missing-tpl' was not found in us-central1.",
      },
      {
        inspection: makeInspection({
          status: 'needs_access',
          liveVerified: false,
          reason: 'The Model Armor API is disabled in this Google Cloud project.',
        }),
        expectedTitle: 'Mask and block not active',
        expectedReason: 'The Model Armor API is disabled in this Google Cloud project.',
      },
      {
        inspection: makeInspection({
          status: 'needs_access',
          liveVerified: false,
          reason: 'Access missing for Model Armor templates.',
        }),
        expectedTitle: 'Mask and block not active',
        expectedReason: 'Access missing for Model Armor templates.',
      },
      {
        inspection: makeInspection({
          status: 'local_dev',
          liveVerified: false,
          reason: 'Running in local development without Google Cloud credentials.',
        }),
        expectedTitle: 'Mask and block not verified',
        expectedReason: 'Running in local development without Google Cloud credentials.',
      },
      {
        inspection: makeInspection({
          status: 'live',
          liveVerified: false,
          reason: 'Live template verification failed.',
        }),
        expectedTitle: 'Mask and block not verified',
        expectedReason: 'Live template verification failed.',
      },
    ];

    for (const c of cases) {
      const posture = resolveGuardrailsPosture({
        mode: 'enforce_mask',
        templateInspection: c.inspection,
      });
      expect(posture.tone).toBe('warn');
      expect(posture.title).toBe(c.expectedTitle);
      expect(posture.title).not.toBe('Mask and block active');
      expect(posture.detail).toContain(c.expectedReason);
      expect(posture.detail.toLowerCase()).not.toContain('refuses calls');
    }

    const loading = resolveGuardrailsPosture({
      mode: 'enforce_mask',
      templateInspection: null,
      templateLoading: true,
    });
    expect(loading.tone).toBe('blue');
    expect(loading.title).toBe('Checking prompt protection');
    expect(loading.title).not.toBe('Mask and block active');

    const off = resolveGuardrailsPosture({
      mode: 'disabled',
      templateInspection: null,
    });
    expect(off.tone).toBe('bad');
    expect(off.title).toBe('Protection off');

    const failedFetch = resolveGuardrailsPosture({
      mode: 'observe_only',
      templateInspection: null,
      templateError: 'Request timed out.',
    });
    expect(failedFetch.tone).toBe('warn');
    expect(failedFetch.detail).toContain('Request timed out.');
  });

  it('keeps ProtectionCard and ModelArmorFiltersCard honest when liveVerified is false and renders single-line toggle classes', () => {
    const unverified = makeInspection({
      status: 'live',
      liveVerified: false,
      reason: 'Template could not be reached.',
    });
    const cardHtml = renderWithProviders(
      createElement(ProtectionCard, {
        settings: makeSettings(),
        canEdit: true,
        onSaved: () => {},
        onStale: async () => {},
        templateInspection: unverified,
      }),
    );
    expect(cardHtml).toContain('Not verified');
    expect(cardHtml).not.toContain('Reachable');
    expect(cardHtml).toMatch(/id="tool-result-pi-action-leave_out"[^>]*text-caption[^>]*whitespace-nowrap/);
    expect(cardHtml).toMatch(/id="tool-result-pi-action-stop_call"[^>]*text-caption[^>]*whitespace-nowrap/);

    const filtersHtml = renderWithProviders(
      createElement(ModelArmorFiltersCard, {
        inspection: unverified,
        loading: false,
        error: null,
        protectionOff: false,
        onRefresh: () => {},
      }),
    );
    expect(filtersHtml).toContain('data-testid="model-armor-state-access"');
    expect(filtersHtml).toContain('Template could not be reached.');
    expect(filtersHtml).not.toContain('data-testid="model-armor-filter-matrix"');
  });

  it('requires Entra ID tenant ID and client ID in onboarding and withholds the step 1 completion tick when missing', () => {
    expect(
      getIncompleteSignInReason({
        activeProvider: 'entra_id',
        entraTenantId: '',
        entraClientId: '',
      }),
    ).toBe('Enter the Microsoft Entra ID tenant ID and application client ID before continuing.');
    expect(
      getIncompleteSignInReason({
        activeProvider: 'entra_id',
        entraTenantId: 'tenant-123',
        entraClientId: '  ',
      }),
    ).toBe('Enter the Microsoft Entra ID application client ID before continuing.');
    expect(
      getIncompleteSignInReason({
        activeProvider: 'entra_id',
        entraTenantId: '',
        entraClientId: 'client-123',
      }),
    ).toBe('Enter the Microsoft Entra ID tenant ID before continuing.');
    expect(
      getIncompleteSignInReason({
        activeProvider: 'entra_id',
        entraTenantId: 'tenant-123',
        entraClientId: 'client-123',
      }),
    ).toBeNull();
    expect(
      getIncompleteSignInReason({
        activeProvider: 'standalone_local',
        entraTenantId: '',
        entraClientId: '',
      }),
    ).toBeNull();

    expect(
      isSignInStepComplete(true, {
        activeProvider: 'entra_id',
        entraTenantId: '',
        entraClientId: '',
      }),
    ).toBe(false);
    expect(
      isSignInStepComplete(true, {
        activeProvider: 'entra_id',
        entraTenantId: 'tenant-123',
        entraClientId: 'client-123',
      }),
    ).toBe(true);
    expect(
      isSignInStepComplete(true, {
        activeProvider: 'standalone_local',
        entraTenantId: '',
        entraClientId: '',
      }),
    ).toBe(true);
  });
});

describe('Release 2 Item #28 (an3): Audit log partition and cluster query hints', () => {
  it('appends optional eventTs, buId, and userEmail hints on getSocLogDetail and updateSocTriage', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/triage')) {
        return new Response(
          JSON.stringify({
            auditId: 'soc-100',
            triageStatus: 'resolved',
            assigneeEmail: null,
            resolutionNote: 'Checked',
            ticketUrl: null,
            updatedBy: 'admin@acme.example',
            updatedAt: '2026-12-30T06:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(makeSocEvent()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await getSocLogDetail('soc-100', {
      eventTs: '2026-12-30T05:15:00.000Z',
      buId: 'bu-core',
      userEmail: 'david@acme.example',
    });
    await getSocLogDetail('soc-101');
    await updateSocTriage(
      'soc-100',
      { triageStatus: 'resolved', assigneeEmail: null, ticketUrl: null, resolutionNote: 'Checked' },
      {
        eventTs: '2026-12-30T05:15:00.000Z',
        buId: 'bu-core',
        userEmail: 'david@acme.example',
      },
    );
    await updateSocTriage('soc-101', { triageStatus: 'false_positive' });

    expect(requestedUrls[0]).toBe(
      '/api/v1/logs/soc/soc-100?eventTs=2026-12-30T05%3A15%3A00.000Z&buId=bu-core&userEmail=david%40acme.example',
    );
    expect(requestedUrls[1]).toBe('/api/v1/logs/soc/soc-101');
    expect(requestedUrls[2]).toBe(
      '/api/v1/logs/soc/soc-100/triage?eventTs=2026-12-30T05%3A15%3A00.000Z&buId=bu-core&userEmail=david%40acme.example',
    );
    expect(requestedUrls[3]).toBe('/api/v1/logs/soc/soc-101/triage');
  });

  it('forwards includeTest and includeEval on getSocLogsPage and exportSocAuditUrl', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ events: [], total: 0, page: 1, limit: 25 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await getSocLogsPage({ page: 1, limit: 25, includeTest: false, includeEval: false });
    await getSocLogsPage({ page: 1, limit: 25 });

    expect(requestedUrls[0]).toContain('includeTest=false');
    expect(requestedUrls[0]).toContain('includeEval=false');
    expect(requestedUrls[1]).not.toContain('includeTest');
    expect(exportSocAuditUrl({ includeTest: false })).toBe('/api/v1/logs/soc/export.json?includeTest=false');
  });

  it('wires list row hints into SecurityFindingDrawer and triage updates', () => {
    const auditSrc = readFileSync(
      resolve(import.meta.dirname, '../components/audit/AuditSecurityView.tsx'),
      'utf8',
    );
    const drawerSrc = readFileSync(
      resolve(import.meta.dirname, '../components/audit/SecurityFindingDrawer.tsx'),
      'utf8',
    );
    expect(auditSrc).toContain('hints={activeLookupHints}');
    expect(auditSrc).toContain('includeTest: false');
    expect(auditSrc).toContain('includeEval: false');
    expect(drawerSrc).toContain('getSocLogDetail(auditId, hintsRef.current)');
    expect(drawerSrc).toContain('eventTs: detail.eventTs || hintsRef.current?.eventTs');
  });
});

describe('Release 2 Item #39 (wa2): Test and evaluation badges, open-case exclusion, and simulator note', () => {
  it('formats neutral Test by <actor>, Test call, and Evaluation badges cleanly', () => {
    expect(auditOriginBadges({ isTest: true, testActorEmail: 'admin@acme.example' })).toEqual([
      { kind: 'test', label: 'Test by admin@acme.example' },
    ]);
    expect(auditOriginBadges({ isTest: true, testActorEmail: '   ' })).toEqual([
      { kind: 'test', label: 'Test call' },
    ]);
    expect(auditOriginBadges({ isEval: true })).toEqual([{ kind: 'eval', label: 'Evaluation' }]);
    expect(auditOriginBadges({ isTest: false, isEval: false })).toEqual([]);
    expect(isSyntheticAuditEvent({ isTest: true })).toBe(true);
    expect(isSyntheticAuditEvent({ isEval: true })).toBe(true);
    expect(isSyntheticAuditEvent({})).toBe(false);
  });

  it('renders Test and Evaluation badges on FindingRow and hides the Open tag for untriaged synthetic rows', () => {
    const testRowHtml = renderWithProviders(
      createElement(
        'table',
        null,
        createElement(
          'tbody',
          null,
          createElement(FindingRow, {
            item: makeSocEvent({
              auditId: 'soc-test-1',
              isTest: true,
              testActorEmail: 'ops@acme.example',
            }),
            model: 'Gemini 2.5 Flash',
            timeZone: 'UTC',
            onOpen: () => {},
          }),
        ),
      ),
    );
    expect(testRowHtml).toContain('Test by ops@acme.example');
    expect(testRowHtml).toContain('Blocked');
    expect(testRowHtml).not.toContain('>Open<');

    const evalRowHtml = renderWithProviders(
      createElement(
        'table',
        null,
        createElement(
          'tbody',
          null,
          createElement(FindingRow, {
            item: makeSocEvent({
              auditId: 'soc-eval-1',
              isEval: true,
            }),
            model: 'Gemini 2.5 Flash',
            timeZone: 'UTC',
            onOpen: () => {},
          }),
        ),
      ),
    );
    expect(evalRowHtml).toContain('Evaluation');
    expect(evalRowHtml).not.toContain('>Open<');

    const realRowHtml = renderWithProviders(
      createElement(
        'table',
        null,
        createElement(
          'tbody',
          null,
          createElement(FindingRow, {
            item: makeSocEvent({ auditId: 'soc-real-1' }),
            model: 'Gemini 2.5 Flash',
            timeZone: 'UTC',
            onOpen: () => {},
          }),
        ),
      ),
    );
    expect(realRowHtml).toContain('>Open<');
    expect(realRowHtml).not.toContain('Test by');
    expect(realRowHtml).not.toContain('Evaluation');
  });

  it('renders the origin badge and calm explanation inside SecurityFindingOriginNotice and toggle in AuditSecurityView', () => {
    const noticeHtml = renderWithProviders(
      createElement(SecurityFindingOriginNotice, {
        item: { isTest: true, isEval: false, testActorEmail: 'ops@acme.example' },
      }),
    );
    expect(noticeHtml).toContain('Test by ops@acme.example');
    expect(noticeHtml).toContain('excluded from Inbox alerts and open case counts');

    const evalNoticeHtml = renderWithProviders(
      createElement(SecurityFindingOriginNotice, {
        item: { isTest: false, isEval: true, testActorEmail: null },
      }),
    );
    expect(evalNoticeHtml).toContain('Evaluation');
    expect(evalNoticeHtml).toContain('automated evaluation run');

    const auditViewHtml = renderWithProviders(
      createElement(AuditSecurityView, { models: [] }),
      'org_admin',
      '/audit/security',
    );
    expect(auditViewHtml).toContain('data-testid="audit-security-show-tests-toggle"');
    expect(auditViewHtml).toContain('Show test calls');
  });

  it('excludes test and evaluation events from open-case counts and the BU heatmap', () => {
    const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    const mixed: SocAuditEvent[] = [
      makeSocEvent({ auditId: 'real-1', isTest: false, isEval: false }),
      makeSocEvent({ auditId: 'test-1', isTest: true, testActorEmail: 'ops@acme.example' }),
      makeSocEvent({ auditId: 'eval-1', isEval: true }),
    ];

    const metrics = computeSocTriageMetrics(mixed, nowMs);
    expect(metrics.totalCases).toBe(1);
    expect(metrics.openCount).toBe(1);

    const matrix = buildBuFindingMatrix(mixed, new Map([['bu-core', 'Core']]));
    expect(matrix.totalFindings).toBe(1);
  });

  it('provides a calm simulator test-label note and displays it on the simulator tab', () => {
    expect(SIMULATOR_TEST_LABEL_NOTE).toBe(
      'Test calls are labeled as tests and do not open real Inbox cases against the selected colleague.',
    );
    expect(simulatorTestLabelNote(true)).toBe(SIMULATOR_TEST_LABEL_NOTE);
    expect(simulatorTestLabelNote(false)).toBe(
      'Test calls are labeled as tests and do not open real Inbox cases.',
    );

    const simHtml = renderWithProviders(
      createElement(GuardrailsPage),
      'org_admin',
      '/guardrails/simulator',
    );
    expect(simHtml).toContain('data-testid="simulator-test-label-note"');
    expect(simHtml).toContain(SIMULATOR_TEST_LABEL_NOTE);
  });
});
