import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCatalogEntry, ModelGardenPreset, OpsSettings } from '@agy/shared';
import { testCandidateModel } from '../api/client';
import { SpendAlertsCard } from '../components/guardrails/SmallCards';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  evaluateEnablementSubmitState,
  extractModelGardenTargetFromPreset,
} from '../components/models/EnableModelGardenDialog';
import {
  ModelGardenProbeErrorBanner,
  ModelGardenRowActions,
  buildGardenRowMenuItems,
  formatCompactGardenPath,
  gcpStatusBadge,
  sanitizeProbeErrorDetail,
  summarizeProbeToast,
} from '../components/models/ModelGardenBrowser';
import { ModelEditForm, buildEditCandidateTestPayload } from '../components/models/catalog/ModelEditForm';
import { ToastCard, ToastProvider } from '../components/ToastProvider';
import {
  BubbleChart,
  BubbleChartLegend,
  buildBubbleChartDrawing,
  type BubblePoint,
} from '../components/viz/BubbleChart';
import { buildQuadrantScatterDrawing } from '../components/viz/QuadrantScatterChart';
import { overlaps } from '../components/viz/scale';
import { textWidth } from '../components/viz/text';
import { SessionContext, type Session } from '../session';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function renderSvgMarkup(node: React.ReactNode, width = 640, height = 384): string {
  return renderToStaticMarkup(createElement('svg', { width, height }, node));
}

function makePreset(overrides: Partial<ModelGardenPreset> = {}): ModelGardenPreset {
  return {
    modelId: 'claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6',
    provider: 'anthropic',
    publisher: 'anthropic',
    tier: 'frontier',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-sonnet-5-6',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1', 'us-east5'],
    launchStage: 'GA',
    pricingSource: 'litellm_live',
    gcpEnablementStatus: 'enabled',
    partnerServiceName: 'anthropic-936.cloudpartnerservices.goog',
    consoleEnableUrl:
      'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?project=acme-ai-project',
    requiresDataSharingProvider: 'ANTHROPIC',
    inputUsdPer1m: 3.0,
    outputUsdPer1m: 15.0,
    cachedInputUsdPer1m: 0.3,
    thinkingOutputUsdPer1m: 15.0,
    longContextThreshold: 200_000,
    longContextMultiplier: 1,
    description: 'Anthropic Claude Sonnet on Vertex AI Model Garden',
    isLiveDiscovered: true,
    ...overrides,
  };
}

function makeActiveCatalogModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    publisherId: 'google',
    tier: 'flash',
    enabled: true,
    lifecycleStatus: 'active',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
    vertexProject: 'acme-ai-project',
    vertexLocation: 'global',
    inputUsdPer1m: 0.5,
    outputUsdPer1m: 2.0,
    cachedInputUsdPer1m: 0.05,
    thinkingOutputUsdPer1m: 2.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    lastLiveTestStatus: 'passed',
    routeSyncStatus: 'synced',
    ...overrides,
  };
}

describe('BubbleChart & QuadrantScatterChart full model labeling', () => {
  const clusteredGeminiPoints: BubblePoint[] = [
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', x: 46, y: 54, size: 540 },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', x: 24, y: 24, size: 240 },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', x: 10, y: 13, size: 130 },
    { id: 'gemini-4-hydrogen-lite', label: 'Gemini 4 Hydrogen Lite', x: 10, y: 10, size: 100 },
    { id: 'gemini-3-5-flash', label: 'Gemini 3.5 Flash', x: 10, y: 9, size: 90 },
  ];

  it('labels all 5 clustered models in BubbleChart including points on the 1:1 diagonal without overlaps', () => {
    const drawing = buildBubbleChartDrawing(640, 384, {
      points: clusteredGeminiPoints,
      xLabel: 'Share of requests',
      yLabel: 'Share of spend',
      fairLine: true,
    });

    expect(drawing.placedNames).toHaveLength(5);
    expect(drawing.unlabeledIndices).toEqual([]);

    const svg = renderSvgMarkup(drawing.svg, 640, 384);
    for (const p of clusteredGeminiPoints) {
      expect(svg).toContain(p.label);
    }
    expect(svg).not.toMatch(/NaN|Infinity/);

    // Verify zero pairwise overlap among placed label boxes
    const boxes = drawing.placedNames.map((nm) => ({
      x: nm.x,
      y: nm.y - 12,
      w: textWidth(nm.text, 600),
      h: 15,
    }));
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        expect(overlaps(boxes[i], boxes[j], 2)).toBe(false);
      }
    }

    // Tight cluster uses subtle hairline leader lines for offset labels
    expect(drawing.placedNames.some((nm) => nm.leader !== null)).toBe(true);
    expect(svg).toContain('stroke-dasharray="2 2"');

    // BubbleChart component renders cleanly
    const componentHtml = renderToStaticMarkup(
      createElement(BubbleChart, {
        label: 'Share of requests against share of spend',
        points: clusteredGeminiPoints,
        xLabel: 'Share of requests',
        yLabel: 'Share of spend',
        fairLine: true,
      }),
    );
    expect(componentHtml).toContain('data-viz="BubbleChart"');
  });

  it('tracks unlabeled overflow points on narrow dense charts and renders interactive BubbleChartLegend', () => {
    const crowdedPoints: BubblePoint[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `model-${idx}`,
      label: `Model Variant ${idx + 1}`,
      x: 10 + (idx % 3) * 0.5,
      y: 10 + Math.floor(idx / 3) * 0.5,
      size: 100 - idx * 5,
    }));

    const narrowDrawing = buildBubbleChartDrawing(340, 320, {
      points: crowdedPoints,
      xLabel: 'Share of requests',
      yLabel: 'Share of spend',
      fairLine: true,
      highlightedId: 'model-9',
    });

    expect(narrowDrawing.placedNames.length).toBeLessThanOrEqual(4);
    expect(narrowDrawing.unlabeledIndices.length).toBeGreaterThan(0);

    const highlightedSvg = renderSvgMarkup(narrowDrawing.svg, 340, 320);
    expect(highlightedSvg).toContain('Model Variant 10');
    expect(highlightedSvg).not.toMatch(/NaN|Infinity/);

    const legendHtml = renderToStaticMarkup(
      createElement(BubbleChartLegend, {
        points: crowdedPoints.slice(0, 5),
        highlightedId: 'model-2',
        onHighlight: () => {},
      }),
    );
    expect(legendHtml).toContain('data-testid="bubble-chart-legend"');
    expect(legendHtml).toContain('data-testid="bubble-legend-pill-model-2"');
    expect(legendHtml).toContain('aria-pressed="true"');
    expect(legendHtml).toContain('Model Variant 3');
  });

  it('labels up to 8 points with diagonal offsets and hairline leader lines in QuadrantScatterChart', () => {
    const eightPoints = [
      { id: 'm1', label: 'Gemini 4 Carbon', x: 920, y: 1.1, size: 500 },
      { id: 'm2', label: 'Gemini 4 Neon', x: 422, y: 5.0, size: 320 },
      { id: 'm3', label: 'Gemini 4 Hydrogen', x: 420, y: 4.8, size: 210 },
      { id: 'm4', label: 'Gemini 4 Lite', x: 418, y: 5.2, size: 190 },
      { id: 'm5', label: 'Claude Sonnet', x: 425, y: 5.4, size: 180 },
      { id: 'm6', label: 'Claude Opus', x: 424, y: 4.6, size: 140 },
      { id: 'm7', label: 'Mistral Large', x: 110, y: 1.8, size: 95 },
      { id: 'm8', label: 'DeepSeek R1', x: 640, y: 8.6, size: 120 },
    ];

    const drawing = buildQuadrantScatterDrawing(740, 340, {
      points: eightPoints,
      xLabel: 'Requests',
      yLabel: 'Error rate',
      yFormat: (v) => `${v.toFixed(1)}%`,
    });
    const svg = renderSvgMarkup(drawing.svg, 740, 340);

    const labeledCount = eightPoints.filter((p) => svg.includes(p.label)).length;
    expect(labeledCount).toBeGreaterThanOrEqual(7);
    expect(svg).toContain('stroke-dasharray="2 2"');
    expect(svg).not.toMatch(/NaN|Infinity/);
  });
});

describe('ModelEditForm allowExisting: true connection check fix', () => {
  it('builds edit connection check payloads with allowExisting: true and sends it via testCandidateModel', async () => {
    const existingModel = makeActiveCatalogModel();
    const payload = buildEditCandidateTestPayload({
      model: existingModel,
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      tier: 'flash',
      deploymentBackend: 'vertex_model_garden_maas',
      wireProtocol: 'genai',
      routingPatch: {
        deploymentBackend: 'vertex_model_garden_maas',
        provider: 'google',
        publisherId: 'google',
        wireProtocol: 'genai',
        upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
        vertexProject: 'acme-ai-project',
        vertexLocation: 'us-central1',
      },
      input: '0.5',
      output: '2.0',
      cached: '0.05',
      thinking: '2.0',
      longFrom: '1000000',
      longTimes: '1',
    });

    expect(payload.modelId).toBe('gemini-4-hydrogen');
    expect(payload.vertexLocation).toBe('us-central1');
    expect(payload.allowExisting).toBe(true);

    const capturedBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          ok: true,
          preFlightStatus: 'completed',
          canPublish: true,
          verificationToken: 'tok-123',
          verificationExpiresAt: '2026-12-26T17:00:00Z',
          specFingerprint: 'fp-1',
          testedAt: '2026-12-26T16:00:00Z',
          totalLatencyMs: 210,
          completedChecks: 5,
          totalChecks: 5,
          checks: [],
          detectedWireProtocol: 'genai',
          egressBoundary: 'in_perimeter_gcp',
          billingReconciliation: 'gcp_billing_export',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    await testCandidateModel(payload);
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.allowExisting).toBe(true);
    expect(capturedBodies[0]?.modelId).toBe('gemini-4-hydrogen');

    // Guard against regressions in ModelEditForm.runConnectionCheck
    const source = readFileSync(
      resolve(import.meta.dirname, '../components/models/catalog/ModelEditForm.tsx'),
      'utf8',
    );
    expect(source).toContain('allowExisting: true');
  });
});

describe('ToastProvider overflow containment', () => {
  it('applies overflow-hidden on toast card and break-words / overflow-wrap:anywhere / line-clamp-4 on description', () => {
    const html = renderToStaticMarkup(
      createElement(ToastCard, {
        toast: {
          id: 'toast-1',
          variant: 'warning',
          title: 'Claude Sonnet 5.6 needs Model Garden access',
          description:
            'projects/acme-ai-project/locations/global/publishers/anthropic/models/claude-sonnet-5-6 https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-sonnet-5-6?project=acme-ai-project',
        },
        onDismiss: () => {},
      }),
    );

    expect(html).toContain('overflow-hidden');
    expect(html).toContain('break-words');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).toContain('line-clamp-4');
  });
});

describe('ModelGardenBrowser & EnableModelGardenDialog honest status and 404 remediation', () => {
  const rawVertex404 =
    `litellm.NotFoundError: Vertex_aiException - b'[{\\n  "error": {\\n    "code": 404,\\n    "message": "Publisher Model \`projects/acme-ai-project/locations/global/publishers/anthropic/models/claude-sonnet-5-6\` was not found or your project does not have access to it. Please ensure you have followed the instructions at https://docs.clo`;

  it('uses honest API enabled status and compact Ready (1P) / Needs enablement labels', () => {
    const enabledBadge = gcpStatusBadge('enabled');
    expect(enabledBadge.label).toBe('API enabled');
    expect(enabledBadge.label).not.toBe('Enabled in Google Cloud');
    expect(enabledBadge.title).toContain('Test and activate');

    const ready1pBadge = gcpStatusBadge('ready_1p');
    expect(ready1pBadge.label).toBe('Ready (1P)');
    expect(ready1pBadge.title).toContain('First-party Google');

    const needsPartnerBadge = gcpStatusBadge('needs_partner_service');
    expect(needsPartnerBadge.label).toBe('Needs enablement');
    expect(needsPartnerBadge.title).toContain('partner service');

    expect(gcpStatusBadge('needs_data_sharing').label).toBe('Needs data sharing');
    expect(gcpStatusBadge('needs_eula').label).toBe('Needs EULA');
  });

  it('formats compact publisher/model slugs without publishers/.../models/ prefix', () => {
    expect(formatCompactGardenPath('anthropic', 'claude-haiku-4-5')).toBe(
      'anthropic/claude-haiku-4-5',
    );
    expect(formatCompactGardenPath('google', 'gemini-4-neon')).toBe('google/gemini-4-neon');
    expect(formatCompactGardenPath('publishers/anthropic/', 'models/claude-sonnet-4-5')).toBe(
      'anthropic/claude-sonnet-4-5',
    );
  });

  it('renders single-line primary CTA + overflow MenuButton on Model Garden rows without 2-row flex-col pyramids', () => {
    const noop = () => {};

    // 1. Needs GCP enablement row: amber Enable in Vertex AI primary CTA + overflow menu
    const needsEnablePreset = makePreset({
      modelId: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      gcpEnablementStatus: 'needs_partner_service',
    });
    const enableRowHtml = renderToStaticMarkup(
      createElement(ModelGardenRowActions, {
        preset: needsEnablePreset,
        activeEntry: null,
        canManage: true,
        activating: false,
        anyActivating: false,
        onOpenCatalog: noop,
        onEnable: noop,
        onQuickActivate: noop,
        onCustomize: noop,
      }),
    );
    expect(enableRowHtml).toContain('inline-flex flex-nowrap items-center justify-end');
    expect(enableRowHtml).not.toContain('flex-col');
    expect(enableRowHtml).toContain('data-testid="btn-enable-garden-claude-haiku-4-5"');
    expect(enableRowHtml).toContain('Enable in Vertex AI');
    expect(enableRowHtml).toContain('data-testid="garden-actions-claude-haiku-4-5"');
    expect(enableRowHtml).not.toContain('data-testid="btn-quick-activate-claude-haiku-4-5"');

    const enableMenu = buildGardenRowMenuItems({
      preset: needsEnablePreset,
      requiresEnable: true,
      activating: false,
      anyActivating: false,
      onQuickActivate: noop,
      onCustomize: noop,
    });
    expect(enableMenu.map((item) => item.label)).toEqual([
      'Test and activate now',
      'Customize before adding…',
      'Open in Google Cloud',
    ]);
    expect(enableMenu.find((i) => i.id === 'open-gcp')?.href).toBe(
      needsEnablePreset.consoleEnableUrl,
    );

    // 2. Ready (1P) row: primary blue Test and activate CTA + overflow menu
    const readyPreset = makePreset({
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      publisher: 'google',
      gcpEnablementStatus: 'ready_1p',
      consoleEnableUrl: undefined,
    });
    const readyRowHtml = renderToStaticMarkup(
      createElement(ModelGardenRowActions, {
        preset: readyPreset,
        activeEntry: null,
        canManage: true,
        activating: false,
        anyActivating: false,
        onOpenCatalog: noop,
        onEnable: noop,
        onQuickActivate: noop,
        onCustomize: noop,
      }),
    );
    expect(readyRowHtml).toContain('inline-flex flex-nowrap items-center justify-end');
    expect(readyRowHtml).not.toContain('flex-col');
    expect(readyRowHtml).toContain('data-testid="btn-quick-activate-gemini-4-neon"');
    expect(readyRowHtml).toContain('Test and activate');
    expect(readyRowHtml).toContain('data-testid="garden-actions-gemini-4-neon"');

    const readyMenu = buildGardenRowMenuItems({
      preset: readyPreset,
      requiresEnable: false,
      activating: false,
      anyActivating: false,
      onQuickActivate: noop,
      onCustomize: noop,
    });
    expect(readyMenu.map((item) => item.label)).toEqual(['Customize before adding…']);

    // 3. Active catalog row: single Open in catalog button without overflow menu
    const activeEntry = makeActiveCatalogModel({ modelId: 'gemini-4-hydrogen' });
    const activeRowHtml = renderToStaticMarkup(
      createElement(ModelGardenRowActions, {
        preset: makePreset({ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' }),
        activeEntry,
        canManage: true,
        activating: false,
        anyActivating: false,
        onOpenCatalog: noop,
        onEnable: noop,
        onQuickActivate: noop,
        onCustomize: noop,
      }),
    );
    expect(activeRowHtml).toContain('data-testid="btn-open-catalog-gemini-4-hydrogen"');
    expect(activeRowHtml).toContain('Open in catalog');
    expect(activeRowHtml).not.toContain('garden-actions-');
  });

  it('links Budget downgrade in ModelEditForm to Routing & fallbacks and expands SpendAlertsCard to 2-column grid when span=12', () => {
    const model = makeActiveCatalogModel();
    const fakeSession = {
      capabilities: {
        gcpProjectId: 'acme-ai-project',
        canEnableModelGardenModels: true,
        modelGardenMaasOnly: true,
      },
    } as unknown as Session;

    const editHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: fakeSession },
          createElement(ModelEditForm, {
            model,
            models: [model],
            globalDowngradeModelId: null,
            globalFallbackModelIds: [],
            onSaving: () => {},
            onSaved: async () => {},
            onDelete: () => {},
          }),
        ),
      ),
    );
    expect(editHtml).toContain('data-testid="model-downgrade-routing-link"');
    expect(editHtml).toContain('Manage global defaults in Routing &amp; fallbacks');
    expect(editHtml).toContain('href="/models/routing"');

    const fakeSettings = {
      runawayHourlyUsdThreshold: 15,
      runawayHourlyReqThreshold: 30,
      updatedAt: '2026-12-26T00:00:00Z',
    } as unknown as OpsSettings;

    const fullWidthAlertsHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(SpendAlertsCard, {
          settings: fakeSettings,
          canEdit: true,
          onSaved: () => {},
          onStale: async () => {},
          span: 12,
        }),
      ),
    );
    expect(fullWidthAlertsHtml).toContain('data-span="12"');
    expect(fullWidthAlertsHtml).toContain('md:grid-cols-2');
    expect(fullWidthAlertsHtml).toContain('Hourly spend threshold');
    expect(fullWidthAlertsHtml).toContain('Hourly request threshold');
  });

  it('sanitizes raw Python Vertex_aiException dumps and renders Open in Model Garden link on 404 failure', () => {
    const preset = makePreset();
    const sanitized = sanitizeProbeErrorDetail(rawVertex404, preset.displayName);
    expect(sanitized.summary).not.toContain("b'[{");
    expect(sanitized.summary).not.toContain('Vertex_aiException');
    expect(sanitized.summary).toContain('Claude Sonnet 5.6');
    expect(sanitized.rawDetail).toBe(rawVertex404);

    const toastCopy = summarizeProbeToast(sanitized.summary);
    expect(toastCopy).not.toContain("b'[{");
    expect(toastCopy.length).toBeLessThanOrEqual(140);

    const bannerHtml = renderToStaticMarkup(
      createElement(ModelGardenProbeErrorBanner, {
        banner: {
          modelName: preset.displayName,
          summary: sanitized.summary,
          triedLocations: ['global', 'us-central1'],
          rawDetail: sanitized.rawDetail,
          consoleEnableUrl: preset.consoleEnableUrl,
          canEnableInVertex: true,
          preset,
        },
        onOpenEnableDialog: () => {},
        onCustomize: () => {},
        onDismiss: () => {},
      }),
    );

    expect(bannerHtml).toContain('data-testid="garden-probe-error-banner"');
    expect(bannerHtml).toContain('Tried global, us-central1');
    expect(bannerHtml).toContain('Open in Model Garden');
    expect(bannerHtml).toContain(preset.consoleEnableUrl!);
    expect(bannerHtml).toContain('Enable in Vertex AI');
    expect(bannerHtml).toContain('Customize');
    expect(bannerHtml).toContain('<details');
    expect(bannerHtml).toContain('Technical details');
  });

  it('handles VERTEX_MODEL_ACCESS_UNAVAILABLE in detectModelGardenEnablementAction and EnableModelGardenDialog', () => {
    const detected = detectModelGardenEnablementAction({
      errorCode: 'VERTEX_MODEL_ACCESS_UNAVAILABLE',
      detail: 'Publisher model was not found or your project does not have access to it.',
      publisher: 'anthropic',
      provider: 'anthropic',
    });
    expect(detected?.code).toBe('VERTEX_MODEL_ACCESS_UNAVAILABLE');
    expect(detected?.buttonLabel).toBe('Open in Model Garden');

    const submitState = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: false,
      enableDataSharing: false,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: null,
      effectiveEnablementStatus: 'enabled',
      requiredActionCode: 'VERTEX_MODEL_ACCESS_UNAVAILABLE',
    });
    expect(submitState.showConsoleFallback).toBe(true);

    const preset = makePreset();
    const target = extractModelGardenTargetFromPreset(preset, 'acme-ai-project', {
      code: 'VERTEX_MODEL_ACCESS_UNAVAILABLE',
      consoleEnableUrl: preset.consoleEnableUrl,
      message: 'Project acme-ai-project does not have access to Claude Sonnet 5.6 in global or us-central1.',
      triedLocations: ['global', 'us-central1'],
    });

    const fakeSession = {
      capabilities: {
        gcpProjectId: 'acme-ai-project',
        canEnableModelGardenModels: true,
        modelGardenMaasOnly: true,
      },
    } as unknown as Session;

    const dialogHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(
          SessionContext.Provider,
          { value: fakeSession },
          createElement(EnableModelGardenDialog, {
            open: true,
            target,
            onClose: () => {},
            afterEnabledActionLabel: 'Test and activate in gateway',
            onAfterEnabledAction: () => {},
          }),
        ),
      ),
    );

    expect(dialogHtml).toContain('API enabled');
    expect(dialogHtml).not.toContain('Enabled in Google Cloud');
    expect(dialogHtml).toContain('enable-mg-access-unavailable-callout');
    expect(dialogHtml).toContain('global, us-central1');
    expect(dialogHtml).toContain('Open in Model Garden');
    expect(dialogHtml).toContain(preset.consoleEnableUrl!);
    expect(dialogHtml).toContain('btn-recheck-model-garden');
    expect(dialogHtml).toContain('enable-mg-cli-command');
  });
});
