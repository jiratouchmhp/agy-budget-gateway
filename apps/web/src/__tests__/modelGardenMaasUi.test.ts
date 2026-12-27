import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  ModelCandidateTestCheck,
  ModelCatalogEntry,
  ModelGardenPreset,
  ModelProvider,
} from '@agy/shared';
import { ModelVendorIcon, inferVendorFromModel } from '../components/icons/BrandIcons';
import { resolveDraftCheckEnablementAction } from '../components/models/catalog/DraftCheck';
import {
  buildDefaultConsoleModelGardenUrl,
  buildFallbackCliCommand,
  computeRecommendedEnablementSelections,
  detectModelGardenEnablementAction,
  evaluateEnablementSubmitState,
  extractModelGardenTargetFromModel,
  extractModelGardenTargetFromPreset,
  isSafeGcpConsoleUrl,
  parsePublisherAndSlug,
} from '../components/models/EnableModelGardenDialog';
import {
  buildDynamicPublisherFilters,
  filterGardenPresets,
  indexCatalogModels,
  isPresetActiveInCatalog,
} from '../components/models/ModelGardenBrowser';
import { CheckRow } from '../components/models/wizard/CheckRow';
import { matchesPresetFamily, matchesPresetSearch } from '../components/models/wizard/logic';
import { allowedViews, parseRoute, routeHref, translateOldAddress } from '../routes';
import { formatProviderLabel } from '../utils/format';

function makePreset(overrides: Partial<ModelGardenPreset> = {}): ModelGardenPreset {
  return {
    modelId: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    provider: 'google',
    publisher: 'google',
    tier: 'pro',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'genai',
    upstreamModelId: 'vertex_ai/gemini-4-neon',
    defaultLocation: 'global',
    supportedLocations: ['global', 'us-central1'],
    launchStage: 'GA',
    pricingSource: 'litellm_live',
    gcpEnablementStatus: 'ready_1p',
    inputUsdPer1m: 1.5,
    outputUsdPer1m: 10.0,
    cachedInputUsdPer1m: 0.15,
    thinkingOutputUsdPer1m: 10.0,
    longContextThreshold: 1_000_000,
    longContextMultiplier: 1,
    description: 'Google 1P Gemini model',
    isLiveDiscovered: true,
    ...overrides,
  };
}

function makeCatalogModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    modelId: 'claude-fable-5-2',
    displayName: 'Claude Fable 5.2',
    provider: 'anthropic',
    publisherId: 'anthropic',
    tier: 'frontier',
    enabled: false,
    lifecycleStatus: 'draft',
    deploymentBackend: 'vertex_model_garden_maas',
    wireProtocol: 'anthropic',
    upstreamModelId: 'vertex_ai/claude-fable-5-2',
    vertexProject: 'example-gcp-project',
    vertexLocation: 'global',
    inputUsdPer1m: 5.0,
    outputUsdPer1m: 25.0,
    cachedInputUsdPer1m: 0.5,
    thinkingOutputUsdPer1m: 25.0,
    longContextThreshold: 200_000,
    longContextMultiplier: 1,
    downgradeTargetModelId: null,
    ...overrides,
  };
}

describe('ModelGardenBrowser dynamic discovery, filtering, and catalog matching', () => {
  const presets: ModelGardenPreset[] = [
    makePreset({
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      provider: 'google',
      publisher: 'google',
      launchStage: 'GA',
      gcpEnablementStatus: 'ready_1p',
      supportedLocations: ['global', 'us-central1'],
    }),
    makePreset({
      modelId: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      provider: 'anthropic',
      publisher: 'anthropic',
      wireProtocol: 'anthropic',
      upstreamModelId: 'vertex_ai/claude-fable-5-2',
      launchStage: 'PUBLIC_PREVIEW',
      gcpEnablementStatus: 'needs_data_sharing',
      requiresDataSharingProvider: 'ANTHROPIC',
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      supportedLocations: ['global', 'us-east5'],
    }),
    makePreset({
      modelId: 'glm-5.2-maas',
      displayName: 'GLM 5.2 MaaS',
      provider: 'zai',
      publisher: 'zai-org',
      wireProtocol: 'openai',
      upstreamModelId: 'vertex_ai/zai-org/glm-5.2-maas',
      launchStage: 'EXPERIMENTAL',
      gcpEnablementStatus: 'needs_partner_service',
      partnerServiceName: 'zai-org.cloudpartnerservices.goog',
      supportedLocations: ['us-central1'],
      defaultLocation: 'us-central1',
    }),
    makePreset({
      modelId: 'future-partner-model',
      displayName: 'Future Partner Model',
      provider: 'vertex_partner',
      publisher: 'acme-ai-labs',
      wireProtocol: 'openai',
      upstreamModelId: 'vertex_ai/acme-ai-labs/future-partner-model',
      launchStage: 'GA',
      gcpEnablementStatus: 'enabled',
      supportedLocations: ['europe-west4'],
      defaultLocation: 'europe-west4',
    }),
  ];

  const activeGemini = makeCatalogModel({
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
    publisherId: 'google',
    upstreamModelId: 'vertex_ai/gemini-4-hydrogen',
    enabled: true,
    lifecycleStatus: 'active',
  });
  const draftClaude = makeCatalogModel();
  const catalogByKey = indexCatalogModels([activeGemini, draftClaude]);

  it('derives publisher filter pills dynamically with zero hardcoded publisher list', () => {
    const pills = buildDynamicPublisherFilters(presets);
    expect(pills.map((p) => p.key)).toEqual(['google', 'acme-ai-labs', 'anthropic', 'zai-org']);
    expect(pills.find((p) => p.key === 'zai-org')?.label).toBe('Zhipu AI (GLM)');
    expect(pills.find((p) => p.key === 'acme-ai-labs')?.label).toBe('Acme Ai Labs');
  });

  it('distinguishes active gateway models from draft/inactive rows', () => {
    expect(isPresetActiveInCatalog(presets[0], catalogByKey)?.modelId).toBe('gemini-4-hydrogen');
    expect(isPresetActiveInCatalog(presets[1], catalogByKey)).toBeNull();
  });

  it('filters by status, publisher, region, preview toggle, and search cleanly', () => {
    expect(
      filterGardenPresets(presets, catalogByKey, {
        search: '',
        publisher: 'all',
        status: 'active',
        region: 'all',
        showPreview: true,
      }).map((p) => p.modelId),
    ).toEqual(['gemini-4-hydrogen']);

    expect(
      filterGardenPresets(presets, catalogByKey, {
        search: '',
        publisher: 'all',
        status: 'needs_enablement',
        region: 'all',
        showPreview: true,
      }).map((p) => p.modelId),
    ).toEqual(['claude-fable-5-2', 'glm-5.2-maas']);

    expect(
      filterGardenPresets(presets, catalogByKey, {
        search: '',
        publisher: 'all',
        status: 'ready',
        region: 'all',
        showPreview: true,
      }).map((p) => p.modelId),
    ).toEqual(['future-partner-model']);

    // Hiding preview/experimental leaves only GA models
    expect(
      filterGardenPresets(presets, catalogByKey, {
        search: '',
        publisher: 'all',
        status: 'all',
        region: 'all',
        showPreview: false,
      }).map((p) => p.modelId),
    ).toEqual(['gemini-4-hydrogen', 'future-partner-model']);

    // Region & dynamic publisher filter
    expect(
      filterGardenPresets(presets, catalogByKey, {
        search: 'glm',
        publisher: 'zai-org',
        status: 'all',
        region: 'us-central1',
        showPreview: true,
      }).map((p) => p.modelId),
    ).toEqual(['glm-5.2-maas']);
  });

  it('supports dynamic publisher and location matching in wizard preset helpers', () => {
    expect(matchesPresetFamily(presets[2], 'zai-org')).toBe(true);
    expect(matchesPresetFamily(presets[3], 'acme-ai-labs')).toBe(true);
    expect(matchesPresetSearch(presets[3], 'europe-west4')).toBe(true);
  });
});

describe('EnableModelGardenDialog consent gate, IAM posture, and Marketplace fallback', () => {
  it('blocks submission until explicit Anthropic data-sharing consent is checked', () => {
    const blocked = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: false,
      enableDataSharing: true,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: null,
    });
    expect(blocked.requiresConsent).toBe(true);
    expect(blocked.canSubmit).toBe(false);
    expect(blocked.showConsoleFallback).toBe(false);

    const allowed = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: false,
      enableDataSharing: true,
      confirmDataSharingConsent: true,
      submitting: false,
      resultStatus: null,
    });
    expect(allowed.canSubmit).toBe(true);
  });

  it('disables submit and reveals Console fallback when IAM is read-only or Marketplace click-through is required', () => {
    const readOnly = evaluateEnablementSubmitState({
      canEnableInApp: false,
      acceptEula: true,
      enablePartnerService: true,
      enableDataSharing: false,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: null,
    });
    expect(readOnly.canSubmit).toBe(false);
    expect(readOnly.showConsoleFallback).toBe(true);

    const marketplaceFallback = evaluateEnablementSubmitState({
      canEnableInApp: true,
      acceptEula: false,
      enablePartnerService: true,
      enableDataSharing: false,
      confirmDataSharingConsent: false,
      submitting: false,
      resultStatus: 'console_action_required',
    });
    expect(marketplaceFallback.showConsoleFallback).toBe(true);
  });

  it('strictly validates GCP Console URLs and constructs safe CLI fallback commands', () => {
    expect(
      isSafeGcpConsoleUrl(
        'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-fable-5-2',
      ),
    ).toBe(true);
    expect(isSafeGcpConsoleUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeGcpConsoleUrl('https://evil.example.com/vertex-ai')).toBe(false);
    expect(isSafeGcpConsoleUrl('http://console.cloud.google.com/vertex-ai')).toBe(false);

    const defaultUrl = buildDefaultConsoleModelGardenUrl({
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      projectId: 'acme-prod-proj',
    });
    expect(isSafeGcpConsoleUrl(defaultUrl)).toBe(true);
    expect(defaultUrl).toContain('project=acme-prod-proj');

    const dataSharingCli = buildFallbackCliCommand({
      projectId: 'acme-prod-proj',
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      location: 'global',
      enableDataSharing: true,
    });
    expect(dataSharingCli).toContain('setPublisherModelConfig?updateMask=data_sharing_enabled_provider');
    expect(dataSharingCli).toContain('ANTHROPIC');

    const partnerCli = buildFallbackCliCommand({
      projectId: 'acme-prod-proj',
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      location: 'global',
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
    });
    expect(partnerCli).toBe(
      'gcloud services enable anthropic-917.cloudpartnerservices.goog --project=acme-prod-proj',
    );
  });

  it('parses publisher and model slug accurately across upstream formats', () => {
    expect(
      parsePublisherAndSlug({
        provider: 'anthropic',
        upstreamModelId: 'vertex_ai/claude-fable-5-2',
        modelId: 'claude-fable-5-2',
      }),
    ).toEqual({ publisher: 'anthropic', modelSlug: 'claude-fable-5-2' });

    expect(
      parsePublisherAndSlug({
        provider: 'deepseek',
        upstreamModelId: 'vertex_ai/deepseek-ai/deepseek-r1-0528-maas',
        modelId: 'deepseek-r1-0528-maas',
      }),
    ).toEqual({ publisher: 'deepseek-ai', modelSlug: 'deepseek-r1-0528-maas' });

    const target = extractModelGardenTargetFromPreset(
      makePreset({
        modelId: 'claude-fable-5-2',
        provider: 'anthropic',
        publisher: 'anthropic',
        upstreamModelId: 'vertex_ai/claude-fable-5-2',
      }),
      'acme-prod-proj',
      {
        code: 'VERTEX_DATA_SHARING_REQUIRED',
        provider: 'ANTHROPIC',
        message: 'Data sharing must be enabled for Anthropic.',
      },
    );
    expect(target.gcpEnablementStatus).toBe('needs_data_sharing');
    expect(target.requiresDataSharingProvider).toBe('ANTHROPIC');
    expect(target.projectId).toBe('acme-prod-proj');
  });

  it('does not auto-select partner service enablement during a data-sharing fix when Service Usage status is unknown/null', () => {
    const target = extractModelGardenTargetFromPreset(
      makePreset({
        modelId: 'claude-fable-5-2',
        provider: 'anthropic',
        publisher: 'anthropic',
        upstreamModelId: 'vertex_ai/claude-fable-5-2',
        partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      }),
      'acme-prod-proj',
      {
        code: 'VERTEX_DATA_SHARING_REQUIRED',
        provider: 'ANTHROPIC',
      },
    );

    const withUnknownPartnerStatus = computeRecommendedEnablementSelections(target, {
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      location: 'global',
      projectId: 'acme-prod-proj',
      gcpEnablementStatus: 'needs_data_sharing',
      eulaAccepted: true,
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      partnerServiceEnabled: null,
      dataSharingEnabledProvider: null,
      canEnableInApp: true,
      checkedAt: '2026-12-24T15:00:00Z',
    });
    expect(withUnknownPartnerStatus.enableDataSharing).toBe(true);
    expect(withUnknownPartnerStatus.enablePartnerService).toBe(false);
    expect(withUnknownPartnerStatus.acceptEula).toBe(false);

    const withConfirmedDisabledPartner = computeRecommendedEnablementSelections(target, {
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      location: 'global',
      projectId: 'acme-prod-proj',
      gcpEnablementStatus: 'needs_partner_service',
      eulaAccepted: true,
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      partnerServiceEnabled: false,
      dataSharingEnabledProvider: null,
      canEnableInApp: true,
      checkedAt: '2026-12-24T15:00:00Z',
    });
    expect(withConfirmedDisabledPartner.enablePartnerService).toBe(true);
    expect(withConfirmedDisabledPartner.enableDataSharing).toBe(true);
  });
});

describe('DraftCheck inline VERTEX_DATA_SHARING_REQUIRED remediation trigger', () => {
  it('detects Anthropic data-sharing 403 error on Claude Fable 5.2 and produces 1-click fix target', () => {
    const claudeDraft = makeCatalogModel();
    const failedCheck: ModelCandidateTestCheck = {
      id: 'live_inference_smoke_test',
      label: 'Live response check',
      severity: 'critical',
      status: 'fail',
      detail:
        "VERTEX_DATA_SHARING_REQUIRED: Access to this model requires data sharing to be enabled for publisher 'anthropic'. Please set PublisherModelConfig.data_sharing_enabled_provider to 'anthropic' via the setPublisherModelConfig API.",
      remediation:
        'Enable publisher data sharing (PublisherModelConfig.data_sharing_enabled_provider) via Enable in Vertex AI.',
    };

    const fix = resolveDraftCheckEnablementAction(claudeDraft, failedCheck, 'acme-prod-proj');
    expect(fix).not.toBeNull();
    expect(fix?.action.code).toBe('VERTEX_DATA_SHARING_REQUIRED');
    expect(fix?.action.provider).toBe('ANTHROPIC');
    expect(fix?.action.buttonLabel).toBe('Enable Anthropic data sharing and re-test');
    expect(fix?.target.publisher).toBe('anthropic');
    expect(fix?.target.modelSlug).toBe('claude-fable-5-2');
    expect(fix?.target.location).toBe('global');

    // Renders CheckRow with the inline remediation button cleanly without crashing
    const html = renderToStaticMarkup(
      createElement(CheckRow, {
        check: failedCheck,
        action: createElement('button', { type: 'button' }, fix!.action.buttonLabel),
      }),
    );
    expect(html).toContain('VERTEX_DATA_SHARING_REQUIRED');
    expect(html).toContain('Enable Anthropic data sharing and re-test');
  });

  it('detects partner service disabled and EULA required, while ignoring external key models', () => {
    const partnerAction = detectModelGardenEnablementAction({
      errorCode: 'VERTEX_PARTNER_SERVICE_DISABLED',
      detail: 'Service anthropic-917.cloudpartnerservices.goog has not been used in project.',
    });
    expect(partnerAction?.code).toBe('VERTEX_PARTNER_SERVICE_DISABLED');
    expect(partnerAction?.partnerServiceName).toBe('anthropic-917.cloudpartnerservices.goog');

    const eulaAction = detectModelGardenEnablementAction({
      detail: 'You must accept the Model Garden EULA before calling this publisher model.',
    });
    expect(eulaAction?.code).toBe('VERTEX_EULA_REQUIRED');

    const externalModel = makeCatalogModel({
      deploymentBackend: 'external_provider_key',
    });
    expect(extractModelGardenTargetFromModel(externalModel, partnerAction)).toBeNull();
  });
});

describe('Model Garden MaaS-only navigation and dynamic publisher labels/icons', () => {
  it('hides Provider keys tab when modelGardenMaasOnly is true and shows it when false', () => {
    expect(
      allowedViews('models', {
        role: 'org_admin',
        canTestModels: true,
        modelGardenMaasOnly: true,
      }).map((v) => v.id),
    ).toEqual(['catalog', 'garden', 'routing', 'analytics', 'evaluations']);

    expect(
      allowedViews('models', {
        role: 'org_admin',
        canTestModels: true,
        modelGardenMaasOnly: false,
      }).map((v) => v.id),
    ).toEqual(['catalog', 'garden', 'routing', 'analytics', 'evaluations', 'credentials']);

    expect(
      allowedViews('models', {
        role: 'bu_admin',
        canTestModels: true,
        modelGardenMaasOnly: true,
      }).map((v) => v.id),
    ).toEqual(['catalog', 'garden', 'routing', 'analytics', 'evaluations']);

    expect(
      allowedViews('models', {
        role: 'finops_viewer',
        canTestModels: true,
        modelGardenMaasOnly: true,
      }).map((v) => v.id),
    ).toEqual(['catalog', 'routing', 'analytics', 'evaluations']);

    expect(routeHref({ page: 'models', view: 'garden' })).toBe('/models/garden');
    expect(parseRoute('/models/garden', '')).toEqual({
      page: 'models',
      view: 'garden',
      params: {},
    });
    expect(routeHref(translateOldAddress('?tab=models&view=garden')!)).toBe('/models/garden');
  });

  it('formats labels and renders vendor icons safely for all new and unknown publishers', () => {
    expect(formatProviderLabel('ai21')).toBe('AI21 Labs');
    expect(formatProviderLabel('zai')).toBe('Zhipu AI (GLM)');
    expect(formatProviderLabel('zai-org')).toBe('Zhipu AI (GLM)');
    expect(formatProviderLabel('writer')).toBe('Writer');
    expect(formatProviderLabel('moonshot')).toBe('Moonshot (Kimi)');
    expect(formatProviderLabel('minimax')).toBe('MiniMax');
    expect(formatProviderLabel('vertex_partner')).toBe('Model Garden Partner');
    expect(formatProviderLabel('next-gen_ai-labs')).toBe('Next Gen Ai Labs');

    expect(inferVendorFromModel('glm-5.2-maas', 'zai-org')).toBe('zai');
    expect(inferVendorFromModel('future-model-1', 'brand-new-publisher')).toBe('vertex_partner');

    const providers: Array<ModelProvider | string> = [
      'google',
      'anthropic',
      'openai',
      'xai',
      'meta',
      'mistral',
      'deepseek',
      'azure_openai',
      'custom_openai',
      'qwen',
      'aws_bedrock',
      'groq',
      'together',
      'openrouter',
      'ai21',
      'zai',
      'writer',
      'moonshot',
      'minimax',
      'vertex_partner',
      'brand-new-publisher',
    ];
    for (const p of providers) {
      const svg = renderToStaticMarkup(createElement(ModelVendorIcon, { provider: p, size: 16 }));
      expect(svg).toContain('<svg');
    }
  });
});
