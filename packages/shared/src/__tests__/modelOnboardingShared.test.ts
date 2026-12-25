import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CORE_1P_GEMINI_MODEL_IDS,
  CreateModelCatalogInputSchema,
  DEFAULT_1P_GEMINI_MODELS,
  DEFAULT_1P_MODEL_CATALOG,
  DEFAULT_MODEL_CATALOG,
  DEFAULT_OPS_SETTINGS,
  EnableModelGardenModelInputSchema,
  EnableModelGardenModelResponseSchema,
  MODEL_ROUTING_FIELDS,
  ModelCandidateTestInputSchema,
  ModelCatalogEntrySchema,
  ModelGardenDedicatedEndpointSchema,
  ModelGardenDiscoveryResponseSchema,
  ModelGardenModelStatusQuerySchema,
  ModelGardenModelStatusResponseSchema,
  ModelGardenPresetSchema,
  ModelLiveTestResponseSchema,
  ModelProviderFilterSchema,
  ModelProviderSchema,
  OpsCapabilitiesSchema,
  OpsSettingsSchema,
  QuickActivateModelGardenInputSchema,
  QuickActivateModelGardenResponseSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
  hasModelRoutingChanges,
  isModelConnectionComplete,
  isModelSelectableForRouting,
  isModelVisibleToUser,
  isSafeHttpsIssuerUrl,
  resolveModelAlias,
  validateModelApiBaseUrl,
  type EnableModelGardenModelInput,
  type EnableModelGardenModelResponse,
  type ModelGardenDiscoveryResponse,
  type ModelGardenModelStatusResponse,
  type ModelGardenPreset,
  type OpsCapabilities,
  type QuickActivateModelGardenInput,
  type QuickActivateModelGardenResponse,
} from '../index.js';

describe('SSRF hardening: isSafeHttpsIssuerUrl & validateModelApiBaseUrl', () => {
  it('blocks trailing-dot metadata/localhost and IPv4-mapped IPv6 bypasses in isSafeHttpsIssuerUrl', () => {
    const blockedUrls = [
      'https://metadata.google.internal/computeMetadata/v1',
      'https://metadata.google.internal./computeMetadata/v1',
      'https://metadata.google.internal.../v1',
      'https://metadata.goog/computeMetadata/v1',
      'https://metadata.goog./v1',
      'https://metadata/v1',
      'https://instance-data.ec2.internal/latest',
      'https://localhost/v1',
      'https://localhost./v1',
      'https://sub.localhost./v1',
      'https://127.0.0.1/v1',
      'https://127.255.255.254/v1',
      'https://127.1/v1',
      'https://2130706433/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://169.254.0.1/v1',
      'https://2852039166/latest/meta-data',
      'https://0xa9fea9fe/latest/meta-data',
      'https://0.0.0.0/v1',
      'https://[::]/v1',
      'https://[::1]/v1',
      'https://[fe80::1]/v1',
      'https://[febf::1]/v1',
      'https://[fd00:ec2::254]/latest/meta-data',
      'https://[fd00:0ec2:0:0:0:0:0:0254]/latest/meta-data',
      'https://[::ffff:169.254.169.254]/latest/meta-data',
      'https://[::ffff:a9fe:a9fe]/latest/meta-data',
      'https://[0:0:0:0:0:ffff:169.254.169.254]/v1',
      'https://[::ffff:0:169.254.169.254]/v1',
      'https://[64:ff9b::169.254.169.254]/v1',
      'https://[::169.254.169.254]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[::ffff:7f00:1]/v1',
      'https://[::ffff:0.0.0.0]/v1',
      'https://10.0.0.42/v1',
      'https://172.16.0.10/v1',
      'https://192.168.1.50/v1',
      'https://100.64.0.1/v1',
      'https://[fd12:3456::1]/v1',
      'https://vllm.prod.internal/v1',
      'https://ollama.local/v1',
      'https://internal-service/v1',
      'http://api.openai.com/v1',
      'https://user:pass@api.openai.com/v1',
    ];

    for (const url of blockedUrls) {
      assert.equal(isSafeHttpsIssuerUrl(url), false, `Expected isSafeHttpsIssuerUrl to reject ${url}`);
    }

    assert.equal(isSafeHttpsIssuerUrl('https://accounts.google.com'), true);
    assert.equal(isSafeHttpsIssuerUrl('https://api.openai.com/v1'), true);
    assert.equal(
      isSafeHttpsIssuerUrl('https://123456.us-central1-999999.prediction.vertexai.goog/v1'),
      true,
    );
  });

  it('unconditionally blocks metadata, loopback, and unspecified even when allowPrivateVpc=true and allowlisted', () => {
    const unconditionallyBlocked = [
      'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254/computeMetadata/v1',
      'https://169.254.10.20/v1',
      'https://metadata.google.internal/v1',
      'https://metadata.google.internal./v1',
      'https://metadata.goog./v1',
      'https://[fd00:ec2::254]/latest',
      'https://[fe80::1]/v1',
      'https://[febf::dead:beef]/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[::ffff:a9fe:a9fe]/v1',
      'https://[64:ff9b::169.254.169.254]/v1',
      'http://localhost:8000/v1',
      'https://localhost./v1',
      'https://foo.localhost./v1',
      'http://127.0.0.1:8000/v1',
      'https://[::1]:8000/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[::ffff:7f00:1]/v1',
      'http://0.0.0.0:8000/v1',
      'https://[::]:8000/v1',
      'https://user:secret@10.0.0.5/v1',
      'ftp://10.0.0.5/v1',
      'http://api.openai.com/v1',
      'https://os.environ/OPENAI_API_BASE',
      'https://${API_BASE}/v1',
    ];

    for (const url of unconditionallyBlocked) {
      const res = validateModelApiBaseUrl(url, {
        allowPrivateVpc: true,
        allowedPrivateHosts: ['*.internal', '169.254.0.0/16', '127.0.0.0/8', '10.0.0.0/8'],
      });
      assert.equal(res.ok, false, `Expected validateModelApiBaseUrl to unconditionally block ${url}`);
    }
  });

  it('enforces private VPC opt-in and host/wildcard/CIDR allowlist in validateModelApiBaseUrl', () => {
    // Public HTTPS works with default options
    const pub = validateModelApiBaseUrl('https://api.openai.com./v1/');
    assert.deepEqual(pub, {
      ok: true,
      normalized: 'https://api.openai.com/v1',
      isPrivate: false,
    });

    const dedicated = validateModelApiBaseUrl(
      'https://123456.us-central1-999999.prediction.vertexai.goog/',
    );
    assert.deepEqual(dedicated, {
      ok: true,
      normalized: 'https://123456.us-central1-999999.prediction.vertexai.goog',
      isPrivate: false,
    });

    // Private VPC endpoints blocked by default (allowPrivateVpc=false)
    assert.equal(validateModelApiBaseUrl('https://10.20.30.40:8000/v1').ok, false);
    assert.equal(validateModelApiBaseUrl('http://vllm.prod.internal:8000/v1').ok, false);
    assert.equal(
      validateModelApiBaseUrl('https://vertex.us-central1.p.googleapis.com/v1').ok,
      false,
    );
    assert.equal(validateModelApiBaseUrl('https://[::ffff:10.20.30.40]/v1').ok, false);

    // Private VPC endpoints permitted when allowPrivateVpc=true with empty allowlist
    const vpcHttp = validateModelApiBaseUrl('http://vllm.prod.internal:8000/v1/', {
      allowPrivateVpc: true,
    });
    assert.deepEqual(vpcHttp, {
      ok: true,
      normalized: 'http://vllm.prod.internal:8000/v1',
      isPrivate: true,
    });

    const psc = validateModelApiBaseUrl('https://vertex.us-central1.p.googleapis.com/v1', {
      allowPrivateVpc: true,
    });
    assert.deepEqual(psc, {
      ok: true,
      normalized: 'https://vertex.us-central1.p.googleapis.com/v1',
      isPrivate: true,
    });

    // Allowlist matching: exact host, wildcard, IPv4 CIDR, IPv6 CIDR, IPv4-mapped IPv6
    const opts = {
      allowPrivateVpc: true,
      allowedPrivateHosts: ['*.prod.internal', '10.20.0.0/16', 'fd12:3456::/32', 'ollama-svc'],
    };

    assert.equal(validateModelApiBaseUrl('http://vllm.prod.internal:8000/v1', opts).ok, true);
    assert.equal(validateModelApiBaseUrl('http://prod.internal:8000/v1', opts).ok, false);
    assert.equal(validateModelApiBaseUrl('http://vllm.staging.internal:8000/v1', opts).ok, false);
    assert.equal(validateModelApiBaseUrl('https://10.20.99.5/v1', opts).ok, true);
    assert.equal(validateModelApiBaseUrl('https://[::ffff:10.20.99.5]/v1', opts).ok, true);
    assert.equal(validateModelApiBaseUrl('https://10.21.0.5/v1', opts).ok, false);
    assert.equal(validateModelApiBaseUrl('https://[fd12:3456::42]:8443/v1', opts).ok, true);
    assert.equal(validateModelApiBaseUrl('https://[fd12:9999::42]:8443/v1', opts).ok, false);
    assert.equal(validateModelApiBaseUrl('http://ollama-svc:11434/v1', opts).ok, true);
    assert.equal(validateModelApiBaseUrl('http://other-svc:11434/v1', opts).ok, false);
  });

  it('OptionalNullableSafeApiBaseSchema blocks metadata/loopback in Zod while allowing private VPC URLs to reach server policy', () => {
    const baseModel = {
      modelId: 'my-vllm-model',
      displayName: 'Self-Hosted vLLM',
      provider: 'custom_openai' as const,
      tier: 'flash' as const,
      inputUsdPer1m: 0,
      outputUsdPer1m: 0,
    };

    // Private VPC URL parses cleanly in Zod so server checks opsSettings.allowPrivateVpcEndpoints
    const vpcParsed = CreateModelCatalogInputSchema.safeParse({
      ...baseModel,
      apiBase: 'http://10.20.30.40:8000/v1',
    });
    assert.equal(vpcParsed.success, true);

    const internalParsed = ModelCandidateTestInputSchema.safeParse({
      modelId: 'my-vllm-model',
      provider: 'custom_openai',
      apiBase: 'http://vllm.prod.internal:8000/v1',
    });
    assert.equal(internalParsed.success, true);

    // Metadata, trailing-dot metadata, IPv4-mapped metadata, loopback, and public http:// are rejected in Zod
    for (const badBase of [
      'https://metadata.google.internal./computeMetadata/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[::ffff:a9fe:a9fe]/v1',
      'https://169.254.169.254/latest',
      'http://localhost:8000/v1',
      'https://localhost./v1',
      'http://127.0.0.1:8000/v1',
      'http://api.openai.com/v1',
      'https://user:pass@10.0.0.5/v1',
    ]) {
      const res = CreateModelCatalogInputSchema.safeParse({
        ...baseModel,
        apiBase: badBase,
      });
      assert.equal(res.success, false, `Expected Zod schema to reject apiBase=${badBase}`);
    }
  });
});

describe('Model visibility & routing predicates (modelVisibility.ts)', () => {
  const activeSynced = {
    modelId: 'gemini-4-neon',
    enabled: true,
    lifecycleStatus: 'active' as const,
    lastLiveTestStatus: 'passed' as const,
    routeSyncStatus: 'synced' as const,
    pilotTeamIds: [],
  };

  it('isModelConnectionComplete rejects disabled, draft, failed, drifted, and draft_not_routed models', () => {
    assert.equal(isModelConnectionComplete(activeSynced), true);
    assert.equal(
      isModelConnectionComplete({ ...activeSynced, lastLiveTestStatus: null, routeSyncStatus: 'config_yaml' }),
      true,
    );
    assert.equal(
      isModelConnectionComplete({ ...activeSynced, lifecycleStatus: 'deprecated' }),
      true,
    );
    assert.equal(
      isModelConnectionComplete({ ...activeSynced, lifecycleStatus: 'pilot' }),
      true,
    );

    assert.equal(isModelConnectionComplete({ ...activeSynced, enabled: false }), false);
    assert.equal(
      isModelConnectionComplete({ ...activeSynced, lifecycleStatus: 'draft' }),
      false,
    );
    assert.equal(
      isModelConnectionComplete({ ...activeSynced, lastLiveTestStatus: 'failed' }),
      false,
    );
    assert.equal(
      isModelConnectionComplete({
        ...activeSynced,
        routeSyncStatus: 'drift_missing_in_gateway',
      }),
      false,
    );
    assert.equal(
      isModelConnectionComplete({
        ...activeSynced,
        routeSyncStatus: 'draft_not_routed',
      }),
      false,
    );
  });

  it('isModelVisibleToUser fails closed on empty pilotTeamIds and enforces teamId + allowedModelIds', () => {
    // Active model visible to all unless allowlist excludes it
    assert.equal(isModelVisibleToUser(activeSynced), true);
    assert.equal(
      isModelVisibleToUser(activeSynced, { allowedModelIds: new Set(['gemini-4-neon']) }),
      true,
    );
    assert.equal(
      isModelVisibleToUser(activeSynced, { allowedModelIds: new Set(['gemini-4-hydrogen']) }),
      false,
    );
    assert.equal(
      isModelVisibleToUser(activeSynced, { allowedModelIds: new Set() }),
      false,
    );

    // Pilot model with empty pilotTeamIds MUST fail closed!
    const emptyPilot = {
      ...activeSynced,
      lifecycleStatus: 'pilot' as const,
      pilotTeamIds: [],
    };
    assert.equal(isModelVisibleToUser(emptyPilot, { teamId: 'team-alpha' }), false);
    assert.equal(
      isModelVisibleToUser({ ...emptyPilot, pilotTeamIds: ['  '] }, { teamId: 'team-alpha' }),
      false,
    );

    // Pilot model visible ONLY to member team when allowPilot !== false
    const scopedPilot = {
      ...activeSynced,
      lifecycleStatus: 'pilot' as const,
      pilotTeamIds: ['team-alpha', 'team-beta'],
    };
    assert.equal(isModelVisibleToUser(scopedPilot, { teamId: 'team-alpha' }), true);
    assert.equal(isModelVisibleToUser(scopedPilot, { teamId: 'team-gamma' }), false);
    assert.equal(isModelVisibleToUser(scopedPilot, { teamId: null }), false);
    assert.equal(isModelVisibleToUser(scopedPilot), false);
    assert.equal(
      isModelVisibleToUser(scopedPilot, { teamId: 'team-alpha', allowPilot: false }),
      false,
    );

    // Draft / failed / drifted models are NEVER visible even if in allowedModelIds
    assert.equal(
      isModelVisibleToUser(
        { ...activeSynced, lifecycleStatus: 'draft' },
        { allowedModelIds: new Set(['gemini-4-neon']) },
      ),
      false,
    );
    assert.equal(
      isModelVisibleToUser(
        { ...activeSynced, lastLiveTestStatus: 'failed' },
        { allowedModelIds: new Set(['gemini-4-neon']) },
      ),
      false,
    );
    assert.equal(
      isModelVisibleToUser(
        { ...activeSynced, routeSyncStatus: 'drift_missing_in_gateway' },
        { allowedModelIds: new Set(['gemini-4-neon']) },
      ),
      false,
    );
  });

  it('isModelSelectableForRouting permits only active, enabled, non-failed, non-drifted models', () => {
    assert.equal(isModelSelectableForRouting(activeSynced), true);
    assert.equal(
      isModelSelectableForRouting({ ...activeSynced, lifecycleStatus: undefined }),
      true,
    );
    assert.equal(
      isModelSelectableForRouting({ ...activeSynced, lifecycleStatus: 'pilot' }),
      false,
    );
    assert.equal(
      isModelSelectableForRouting({ ...activeSynced, lifecycleStatus: 'deprecated' }),
      false,
    );
    assert.equal(
      isModelSelectableForRouting({ ...activeSynced, lifecycleStatus: 'draft' }),
      false,
    );
    assert.equal(isModelSelectableForRouting({ ...activeSynced, enabled: false }), false);
    assert.equal(
      isModelSelectableForRouting({ ...activeSynced, lastLiveTestStatus: 'failed' }),
      false,
    );
    assert.equal(
      isModelSelectableForRouting({
        ...activeSynced,
        routeSyncStatus: 'drift_missing_in_gateway',
      }),
      false,
    );
  });

  it('MODEL_ROUTING_FIELDS & hasModelRoutingChanges detect routing/auth edits while ignoring metadata/pricing edits', () => {
    for (const expectedField of [
      'provider',
      'deploymentBackend',
      'wireProtocol',
      'upstreamModelId',
      'vertexProject',
      'vertexLocation',
      'vertexEndpointId',
      'apiBase',
      'apiVersion',
      'awsRegion',
      'credentialId',
      'extraHeaders',
      'authHeaderName',
      'authHeaderPrefix',
      'allowKeylessAuth',
      'inlineApiKey',
    ]) {
      assert.ok(
        (MODEL_ROUTING_FIELDS as readonly string[]).includes(expectedField),
        `MODEL_ROUTING_FIELDS missing ${expectedField}`,
      );
    }

    const existing = {
      provider: 'azure_openai' as const,
      deploymentBackend: 'external_provider_key' as const,
      wireProtocol: 'openai' as const,
      upstreamModelId: 'gpt-4o',
      apiBase: 'https://my-azure.openai.azure.com',
      apiVersion: '2024-10-21',
      extraHeaders: { 'X-Tenant': 'acme', 'X-App': 'agy' },
      allowKeylessAuth: false,
    };

    // Metadata / pricing only -> false
    assert.equal(
      hasModelRoutingChanges(existing, {
        displayName: 'Renamed Model',
        inputUsdPer1m: 5,
        deprecationNotice: 'Migrating soon',
      }),
      false,
    );

    // Same extraHeaders in different key order -> false
    assert.equal(
      hasModelRoutingChanges(existing, {
        extraHeaders: { 'X-App': 'agy', 'X-Tenant': 'acme' },
      }),
      false,
    );

    // Mutating apiVersion, awsRegion, extraHeaders, allowKeylessAuth, or supplying inlineApiKey -> true
    assert.equal(hasModelRoutingChanges(existing, { apiVersion: '2025-01-01-preview' }), true);
    assert.equal(hasModelRoutingChanges(existing, { awsRegion: 'us-east-1' }), true);
    assert.equal(
      hasModelRoutingChanges(existing, { extraHeaders: { 'X-Tenant': 'other' } }),
      true,
    );
    assert.equal(hasModelRoutingChanges(existing, { allowKeylessAuth: true }), true);
    assert.equal(hasModelRoutingChanges(existing, { inlineApiKey: 'sk-new-secret-key' }), true);
  });
});

describe('resolveModelAlias provider prefix parity', () => {
  it('strips all provider prefixes matching gateway/callbacks.py', () => {
    const cases: Array<[string, string]> = [
      ['vertex_ai/gemini-4-neon', 'gemini-4-neon'],
      ['gemini/gemini-4-hydrogen', 'gemini-4-hydrogen'],
      ['models/gemini-4-carbon', 'gemini-4-carbon'],
      ['google/gemini-4-argon', 'gemini-4-argon'],
      ['openai/gpt-6.3-astra', 'gpt-6.3-astra'],
      ['anthropic/claude-sonnet-5-5', 'claude-sonnet-5-5'],
      ['xai/grok-4.7', 'grok-4.7'],
      ['meta/llama-4-maverick-17b-128e-instruct-maas', 'llama-4-maverick-17b-128e-instruct-maas'],
      ['vertex_ai/meta/llama-4-maverick-17b-128e-instruct-maas', 'llama-4-maverick-17b-128e-instruct-maas'],
      ['mistral/mistral-large-2411', 'mistral-large-2411'],
      ['mistralai/mistral-large-2411', 'mistral-large-2411'],
      ['vertex_ai/mistralai/mistral-large-2411', 'mistral-large-2411'],
      ['deepseek/deepseek-r1-0528-maas', 'deepseek-r1-0528-maas'],
      ['deepseek-ai/deepseek-r1-0528-maas', 'deepseek-r1-0528-maas'],
      ['vertex_ai/deepseek-ai/deepseek-r1-0528-maas', 'deepseek-r1-0528-maas'],
      ['azure/gpt-4o', 'gpt-4o'],
      ['qwen/qwen3-coder-480b', 'qwen3-coder-480b'],
      ['vertex_ai/qwen/qwen3-coder-480b@001', 'qwen3-coder-480b'],
      ['bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0', 'anthropic.claude-3-5-sonnet-20241022-v2:0'],
      ['groq/llama-3.3-70b-versatile', 'llama-3.3-70b-versatile'],
      ['together/llama-3.3-70b', 'llama-3.3-70b'],
      ['together_ai/llama-3.3-70b', 'llama-3.3-70b'],
      ['openrouter/anthropic/claude-sonnet-5-5', 'claude-sonnet-5-5'],
      ['openai_compatible/my-vllm-qwen', 'my-vllm-qwen'],
      [
        'projects/my-proj/locations/us-central1/publishers/deepseek-ai/models/deepseek-r1-0528-maas@default',
        'deepseek-r1-0528-maas',
      ],
    ];

    for (const [input, expected] of cases) {
      assert.equal(resolveModelAlias(input), expected, `resolveModelAlias(${input})`);
    }
  });
});

describe('Expanded provider, header, dedicated endpoint, spoof-stripping & OpsSettings schemas', () => {
  it('accepts new providers in ModelProviderSchema & ModelProviderFilterSchema', () => {
    for (const p of ['qwen', 'aws_bedrock', 'groq', 'together', 'openrouter']) {
      assert.equal(ModelProviderSchema.safeParse(p).success, true, `ModelProviderSchema: ${p}`);
      assert.equal(
        ModelProviderFilterSchema.safeParse(p).success,
        true,
        `ModelProviderFilterSchema: ${p}`,
      );
    }
  });

  it('validates extraHeaders, authHeaderName, authHeaderPrefix, awsRegion, apiVersion, allowKeylessAuth', () => {
    const valid = CreateModelCatalogInputSchema.parse({
      modelId: 'Bedrock-Claude-3-5',
      displayName: 'Bedrock Claude 3.5',
      provider: 'aws_bedrock',
      tier: 'pro',
      inputUsdPer1m: 3,
      outputUsdPer1m: 15,
      apiVersion: '2024-10-21',
      awsRegion: 'us-east-1',
      extraHeaders: {
        'X-Custom-Tenant': 'acme-corp',
        'Ocp-Apim-Subscription-Key': 'sub-key-123',
      },
      authHeaderName: 'Ocp-Apim-Subscription-Key',
      authHeaderPrefix: '',
      allowKeylessAuth: true,
    });

    // modelId canonicalized to lowercase
    assert.equal(valid.modelId, 'bedrock-claude-3-5');
    assert.equal(valid.awsRegion, 'us-east-1');
    assert.equal(valid.apiVersion, '2024-10-21');
    // Empty authHeaderPrefix MUST be preserved (not turned into null) for raw header tokens
    assert.equal(valid.authHeaderPrefix, '');
    assert.equal(valid.allowKeylessAuth, true);

    // Trailing space in authHeaderPrefix preserved (e.g. "Bearer ")
    const bearer = UpdateModelCatalogInputSchema.parse({
      authHeaderName: 'Authorization',
      authHeaderPrefix: 'Bearer ',
    });
    assert.equal(bearer.authHeaderPrefix, 'Bearer ');
    assert.equal(bearer.allowKeylessAuth, undefined);

    // Rejects forbidden header names in extraHeaders and authHeaderName
    for (const forbidden of [
      'Host',
      'host',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'X-AGY-User-Id',
      'x-agy-budget-action',
      'Bad Header',
      'X-Test:Inject',
    ]) {
      assert.equal(
        CreateModelCatalogInputSchema.safeParse({
          modelId: 'bad-hdr',
          displayName: 'Bad Header',
          provider: 'custom_openai',
          tier: 'flash',
          inputUsdPer1m: 0,
          outputUsdPer1m: 0,
          extraHeaders: { [forbidden]: 'value' },
        }).success,
        false,
        `extraHeaders should reject header '${forbidden}'`,
      );
      assert.equal(
        ModelCandidateTestInputSchema.safeParse({
          modelId: 'bad-hdr',
          provider: 'custom_openai',
          authHeaderName: forbidden,
        }).success,
        false,
        `authHeaderName should reject header '${forbidden}'`,
      );
    }

    // Rejects CR/LF/NUL and env interpolation in header values & authHeaderPrefix
    assert.equal(
      UpdateModelCatalogInputSchema.safeParse({
        extraHeaders: { 'X-Safe': 'ok\r\nX-Injected: evil' },
      }).success,
      false,
    );
    assert.equal(
      UpdateModelCatalogInputSchema.safeParse({
        extraHeaders: { 'X-Safe': 'os.environ/LITELLM_MASTER_KEY' },
      }).success,
      false,
    );
    assert.equal(
      UpdateModelCatalogInputSchema.safeParse({
        authHeaderPrefix: 'Bearer\nEvil',
      }).success,
      false,
    );
    assert.equal(
      UpdateModelCatalogInputSchema.safeParse({
        authHeaderPrefix: 'x'.repeat(33),
      }).success,
      false,
    );
  });

  it('strips spoofable system-managed fields from CreateModelCatalogInputSchema and UpdateModelCatalogInputSchema', () => {
    const spoofedPayload = {
      modelId: 'spoof-attempt',
      displayName: 'Spoof Attempt',
      provider: 'openai',
      tier: 'pro',
      inputUsdPer1m: 2,
      outputUsdPer1m: 10,
      lastLiveTestStatus: 'passed',
      lastLiveTestAt: '2026-12-24T00:00:00Z',
      lastLiveTestLatencyMs: 42,
      lastLiveTestError: 'fake error',
      lastLiveTestRemediation: 'fake remediation',
      complianceApprovedAt: '2026-12-24T00:00:00Z',
      complianceApprovedBy: 'fake-admin@example.com',
      litellmModelId: 'fake-litellm-id',
      routeSyncStatus: 'synced',
    };

    const created = CreateModelCatalogInputSchema.parse(spoofedPayload) as Record<string, unknown>;
    const updated = UpdateModelCatalogInputSchema.parse(spoofedPayload) as Record<string, unknown>;

    for (const field of [
      'lastLiveTestStatus',
      'lastLiveTestAt',
      'lastLiveTestLatencyMs',
      'lastLiveTestError',
      'lastLiveTestRemediation',
      'complianceApprovedAt',
      'complianceApprovedBy',
      'litellmModelId',
      'routeSyncStatus',
    ]) {
      assert.equal(field in created, false, `CreateModelCatalogInputSchema must strip ${field}`);
      assert.equal(field in updated, false, `UpdateModelCatalogInputSchema must strip ${field}`);
    }

    // Meanwhile ModelCatalogEntrySchema accepts the persisted fields cleanly
    const entry = ModelCatalogEntrySchema.parse({
      ...spoofedPayload,
      enabled: true,
      cachedInputUsdPer1m: 0,
      thinkingOutputUsdPer1m: 0,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: null,
    });
    assert.equal(entry.lastLiveTestError, 'fake error');
    assert.equal(entry.lastLiveTestRemediation, 'fake remediation');
  });

  it('parses ModelGardenDedicatedEndpointSchema with DNS, enabled flag, and deployedModels', () => {
    const parsed = ModelGardenDedicatedEndpointSchema.parse({
      endpointId: '1234567890',
      displayName: 'vLLM Qwen Dedicated',
      location: 'us-central1',
      resourceName: 'projects/acme-prod/locations/us-central1/endpoints/1234567890',
      deployedModelsCount: 1,
      dedicatedEndpointDns: '1234567890.us-central1-999999.prediction.vertexai.goog',
      dedicatedEndpointEnabled: true,
      deployedModels: [
        {
          id: 'dm-1',
          displayName: 'qwen3-coder-32b',
          model: 'projects/acme-prod/locations/us-central1/models/qwen3-coder-32b',
        },
      ],
    });
    assert.equal(
      parsed.dedicatedEndpointDns,
      '1234567890.us-central1-999999.prediction.vertexai.goog',
    );
    assert.equal(parsed.dedicatedEndpointEnabled, true);
    assert.equal(parsed.deployedModels?.length, 1);
  });

  it('defaults OpsSettingsSchema private VPC settings to false/[] and aligns allowManagedVaultApiKeys', () => {
    const parsed = OpsSettingsSchema.parse({
      ...DEFAULT_OPS_SETTINGS,
      allowManagedVaultApiKeys: undefined,
      allowPrivateVpcEndpoints: undefined,
      allowedPrivateEndpointHosts: undefined,
      updatedAt: '2026-12-24T00:00:00Z',
    });

    assert.equal(parsed.allowPrivateVpcEndpoints, false);
    assert.deepEqual(parsed.allowedPrivateEndpointHosts, []);
    assert.equal(parsed.allowManagedVaultApiKeys, true);
    assert.equal(DEFAULT_OPS_SETTINGS.allowPrivateVpcEndpoints, false);
    assert.deepEqual(DEFAULT_OPS_SETTINGS.allowedPrivateEndpointHosts, []);
    assert.equal(DEFAULT_OPS_SETTINGS.allowManagedVaultApiKeys, true);

    // UpdateOpsSettingsInputSchema validates private endpoint host allowlist entries
    const validUpdate = UpdateOpsSettingsInputSchema.parse({
      allowPrivateVpcEndpoints: true,
      allowedPrivateEndpointHosts: ['  *.Prod.Internal. ', '10.20.0.0/16', '*.prod.internal'],
    });
    assert.deepEqual(validUpdate.allowedPrivateEndpointHosts, ['*.prod.internal', '10.20.0.0/16']);

    // Rejects metadata/loopback/wildcard-all in allowedPrivateEndpointHosts
    for (const badPattern of [
      'metadata.google.internal',
      '169.254.169.254',
      '169.254.0.0/16',
      '127.0.0.1',
      'localhost',
      '*',
      '0.0.0.0/0',
    ]) {
      assert.equal(
        UpdateOpsSettingsInputSchema.safeParse({
          allowedPrivateEndpointHosts: [badPattern],
        }).success,
        false,
        `allowedPrivateEndpointHosts should reject '${badPattern}'`,
      );
    }
  });
});

describe('Dynamic Model Garden MaaS contracts, publishers, enablement & 1P seed catalog', () => {
  it('accepts future-proof Model Garden publishers in ModelProviderSchema, ModelProviderFilterSchema & resolveModelAlias', () => {
    for (const p of ['ai21', 'zai', 'writer', 'moonshot', 'minimax', 'vertex_partner']) {
      assert.equal(ModelProviderSchema.safeParse(p).success, true, `ModelProviderSchema: ${p}`);
      assert.equal(
        ModelProviderFilterSchema.safeParse(p).success,
        true,
        `ModelProviderFilterSchema: ${p}`,
      );
    }

    const aliasCases: Array<[string, string]> = [
      ['vertex_ai/zai-org/glm-5.2-maas', 'glm-5.2-maas'],
      ['vertex_ai/ai21/jamba-1.5-large', 'jamba-1.5-large'],
      ['vertex_ai/writer/palmyra-x-004', 'palmyra-x-004'],
      ['vertex_ai/moonshotai/kimi-k2-maas', 'kimi-k2-maas'],
      ['vertex_ai/minimaxai/minimax-m1-maas', 'minimax-m1-maas'],
      ['projects/acme/locations/global/publishers/zai-org/models/glm-5.2-maas@default', 'glm-5.2-maas'],
    ];
    for (const [input, expected] of aliasCases) {
      assert.equal(resolveModelAlias(input), expected, `resolveModelAlias(${input})`);
    }
  });

  it('validates optional publisherId on model catalog & candidate test schemas', () => {
    const created = CreateModelCatalogInputSchema.parse({
      modelId: 'glm-5.2-maas',
      displayName: 'GLM 5.2 MaaS',
      provider: 'zai',
      publisherId: 'ZAI-Org',
      tier: 'pro',
      inputUsdPer1m: 1.0,
      outputUsdPer1m: 4.0,
    });
    assert.equal(created.publisherId, 'zai-org');

    const cleared = UpdateModelCatalogInputSchema.parse({ publisherId: '' });
    assert.equal(cleared.publisherId, null);

    const candidate = ModelCandidateTestInputSchema.parse({
      modelId: 'glm-5.2-maas',
      provider: 'vertex_partner',
      publisherId: 'deepseek-ai',
    });
    assert.equal(candidate.publisherId, 'deepseek-ai');

    const entry = ModelCatalogEntrySchema.parse({
      modelId: 'glm-5.2-maas',
      displayName: 'GLM 5.2 MaaS',
      provider: 'zai',
      publisherId: 'zai-org',
      tier: 'pro',
      enabled: true,
      inputUsdPer1m: 1,
      outputUsdPer1m: 4,
      cachedInputUsdPer1m: 0.1,
      thinkingOutputUsdPer1m: 4,
      longContextThreshold: 200_000,
      longContextMultiplier: 1,
      downgradeTargetModelId: 'gemini-4-hydrogen',
    });
    assert.equal(entry.publisherId, 'zai-org');

    for (const badPub of ['../google', 'google/models', 'a..b', 'os.environ/PUB', '${PUB}', 'bad pub']) {
      assert.equal(
        CreateModelCatalogInputSchema.safeParse({
          modelId: 'glm-5.2-maas',
          displayName: 'GLM 5.2 MaaS',
          provider: 'zai',
          publisherId: badPub,
          tier: 'pro',
          inputUsdPer1m: 1,
          outputUsdPer1m: 4,
        }).success,
        false,
        `publisherId should reject '${badPub}'`,
      );
    }
  });

  it('supports backward-compatible and enriched ModelGardenPreset & ModelGardenDiscoveryResponse schemas', () => {
    const legacyPreset: ModelGardenPreset = ModelGardenPresetSchema.parse({
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      provider: 'google',
      tier: 'pro',
      deploymentBackend: 'vertex_model_garden_maas',
      wireProtocol: 'genai',
      upstreamModelId: 'vertex_ai/gemini-4-neon',
      defaultLocation: 'global',
      inputUsdPer1m: 3,
      outputUsdPer1m: 15,
      cachedInputUsdPer1m: 0.15,
      thinkingOutputUsdPer1m: 15,
      longContextThreshold: 1_000_000,
      longContextMultiplier: 1,
      description: '1P Gemini Pro tier',
    });
    assert.equal(legacyPreset.modelId, 'gemini-4-neon');
    assert.equal(legacyPreset.gcpEnablementStatus, undefined);

    const enrichedPreset: ModelGardenPreset = ModelGardenPresetSchema.parse({
      ...legacyPreset,
      modelId: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      provider: 'anthropic',
      tier: 'frontier',
      wireProtocol: 'anthropic',
      upstreamModelId: 'vertex_ai/claude-fable-5-2',
      isLiveDiscovered: true,
      resourceName: 'publishers/anthropic/models/claude-fable-5-2',
      publisher: 'anthropic',
      versionId: '20261101',
      launchStage: 'GA',
      supportedLocations: ['global', 'us-central1'],
      pricingSource: 'litellm_live',
      gcpEnablementStatus: 'needs_data_sharing',
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      consoleEnableUrl: 'https://console.cloud.google.com/vertex-ai/publishers/anthropic/model-garden/claude-fable-5-2',
      requiresDataSharingProvider: 'ANTHROPIC',
      openSourceCategory: 'PROPRIETARY',
    });
    assert.equal(enrichedPreset.gcpEnablementStatus, 'needs_data_sharing');
    assert.equal(enrichedPreset.requiresDataSharingProvider, 'ANTHROPIC');
    assert.deepEqual(enrichedPreset.supportedLocations, ['global', 'us-central1']);

    const discovery: ModelGardenDiscoveryResponse = ModelGardenDiscoveryResponseSchema.parse({
      projectId: 'acme-prod',
      location: 'us-central1',
      liveDiscoveryStatus: 'live',
      liveDiscoveryMessage: null,
      presets: [legacyPreset, enrichedPreset],
      dedicatedEndpoints: [],
      serviceUsageChecked: true,
      pricingHintsSource: 'gateway_litellm',
      discoveredPublishers: ['google', 'anthropic', 'zai-org'],
      cachedAt: '2026-12-24T14:00:00Z',
    });
    assert.equal(discovery.serviceUsageChecked, true);
    assert.equal(discovery.pricingHintsSource, 'gateway_litellm');
    assert.deepEqual(discovery.discoveredPublishers, ['google', 'anthropic', 'zai-org']);

    // Invalid enum values are rejected
    assert.equal(
      ModelGardenPresetSchema.safeParse({ ...enrichedPreset, launchStage: 'BETA' }).success,
      false,
    );
    assert.equal(
      ModelGardenPresetSchema.safeParse({
        ...enrichedPreset,
        requiresDataSharingProvider: 'OPENAI',
      }).success,
      false,
    );
  });

  it('validates ModelGardenModelStatusQuerySchema & ModelGardenModelStatusResponseSchema', () => {
    const query = ModelGardenModelStatusQuerySchema.parse({
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      partnerServiceName: 'Anthropic-917.cloudpartnerservices.goog',
    });
    assert.equal(query.location, 'global');
    assert.equal(query.partnerServiceName, 'anthropic-917.cloudpartnerservices.goog');

    const statusResp: ModelGardenModelStatusResponse = ModelGardenModelStatusResponseSchema.parse({
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      location: 'global',
      projectId: 'acme-prod',
      gcpEnablementStatus: 'needs_data_sharing',
      eulaAccepted: true,
      partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
      partnerServiceEnabled: true,
      dataSharingEnabledProvider: null,
      consoleEnableUrl: 'https://console.cloud.google.com/vertex-ai/model-garden',
      cliCommand: 'curl -X POST https://aiplatform.googleapis.com/...',
      canEnableInApp: true,
      checkedAt: '2026-12-24T14:30:00Z',
    });
    assert.equal(statusResp.canEnableInApp, true);
    assert.equal(statusResp.gcpEnablementStatus, 'needs_data_sharing');
  });

  it('strictly validates EnableModelGardenModelInputSchema against partnerServiceName SSRF & slug injection', () => {
    const parsed: EnableModelGardenModelInput = EnableModelGardenModelInputSchema.parse({
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      projectId: 'acme-prod-01',
      partnerServiceName: 'Anthropic-917.cloudpartnerservices.goog',
      acceptEula: true,
      enablePartnerService: true,
      enableDataSharingProvider: 'ANTHROPIC',
      confirmDataSharingConsent: true,
    });
    assert.equal(parsed.location, 'global');
    assert.equal(parsed.partnerServiceName, 'anthropic-917.cloudpartnerservices.goog');

    // Empty partnerServiceName normalizes cleanly to null
    const emptyPartner = EnableModelGardenModelInputSchema.parse({
      publisher: 'google',
      modelSlug: 'gemini-4-neon',
      partnerServiceName: '',
    });
    assert.equal(emptyPartner.partnerServiceName, null);

    // Rejects arbitrary GCP APIs, suffix spoofs, URLs, path traversal, env interpolation, and malformed DNS
    for (const badService of [
      'aiplatform.googleapis.com',
      'serviceusage.googleapis.com',
      'iam.googleapis.com',
      'cloudpartnerservices.goog',
      '.cloudpartnerservices.goog',
      'a.cloudpartnerservices.goog',
      'anthropic.cloudpartnerservices.goog.evil.com',
      'https://anthropic-917.cloudpartnerservices.goog',
      'anthropic-917.cloudpartnerservices.goog/../../other',
      'anthropic-917.cloudpartnerservices.goog?x=1',
      'anthropic..917.cloudpartnerservices.goog',
      'anthropic-.cloudpartnerservices.goog',
      'anthropic.-917.cloudpartnerservices.goog',
      'metadata.google.internal',
      '${SERVICE}.cloudpartnerservices.goog',
      'os.environ/SVC.cloudpartnerservices.goog',
      'anthropic-917.cloudpartnerservices.goog\r\nX-Injected: 1',
      `${'a'.repeat(122)}.cloudpartnerservices.goog`,
    ]) {
      assert.equal(
        EnableModelGardenModelInputSchema.safeParse({
          publisher: 'anthropic',
          modelSlug: 'claude-fable-5-2',
          partnerServiceName: badService,
        }).success,
        false,
        `partnerServiceName MUST reject '${badService}'`,
      );
    }

    // Rejects unsafe publisher, modelSlug, location, projectId, and data-sharing provider
    for (const badInput of [
      { publisher: '../anthropic', modelSlug: 'claude-fable-5-2' },
      { publisher: 'anthropic/models', modelSlug: 'claude-fable-5-2' },
      { publisher: 'a..b', modelSlug: 'claude-fable-5-2' },
      { publisher: 'anthropic', modelSlug: '../../secrets' },
      { publisher: 'anthropic', modelSlug: 'claude-fable-5-2:enable' },
      { publisher: 'anthropic', modelSlug: 'os.environ/MODEL' },
      { publisher: 'anthropic', modelSlug: 'claude-fable-5-2', location: 'US-CENTRAL1' },
      { publisher: 'anthropic', modelSlug: 'claude-fable-5-2', location: 'global/../../' },
      { publisher: 'anthropic', modelSlug: 'claude-fable-5-2', projectId: 'INVALID_PROJ' },
      {
        publisher: 'anthropic',
        modelSlug: 'claude-fable-5-2',
        enableDataSharingProvider: 'OPENAI',
      },
    ]) {
      assert.equal(
        EnableModelGardenModelInputSchema.safeParse(badInput).success,
        false,
        `EnableModelGardenModelInputSchema MUST reject ${JSON.stringify(badInput)}`,
      );
    }

    const resp: EnableModelGardenModelResponse = EnableModelGardenModelResponseSchema.parse({
      ok: true,
      status: 'enabled',
      steps: [
        { id: 'eula', label: 'Model Garden EULA', status: 'pass', detail: 'Accepted' },
        {
          id: 'partner_service',
          label: 'Partner service',
          status: 'skipped',
          detail: 'Already enabled',
        },
        {
          id: 'data_sharing',
          label: 'Anthropic data sharing',
          status: 'pass',
          detail: 'Enabled via setPublisherModelConfig',
        },
      ],
      consoleEnableUrl: null,
      cliCommand: null,
      message: 'Model enabled in Vertex AI.',
    });
    assert.equal(resp.ok, true);
    assert.equal(resp.steps.length, 3);
  });

  it('validates QuickActivateModelGardenInputSchema & QuickActivateModelGardenResponseSchema', () => {
    // Minimal quick-activate keeps location undefined so backend can pick discovered defaultLocation
    const minimal: QuickActivateModelGardenInput = QuickActivateModelGardenInputSchema.parse({
      publisher: 'zai-org',
      modelSlug: 'glm-5.2-maas',
    });
    assert.equal(minimal.location, undefined);
    assert.equal(minimal.publisher, 'zai-org');

    const customized: QuickActivateModelGardenInput = QuickActivateModelGardenInputSchema.parse({
      publisher: 'anthropic',
      modelSlug: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      modelId: 'Claude-Fable-5-2',
      location: 'global',
      projectId: 'acme-prod-01',
      inputUsdPer1m: 8,
      outputUsdPer1m: 40,
      cachedInputUsdPer1m: 0.2,
      thinkingOutputUsdPer1m: 40,
      tier: 'frontier',
      lifecycleStatus: 'pilot',
      pilotTeamIds: ['team-platform', 'team-platform'],
      downgradeTargetModelId: 'gemini-4-hydrogen',
    });
    assert.equal(customized.modelId, 'claude-fable-5-2');
    assert.deepEqual(customized.pilotTeamIds, ['team-platform']);

    // Rejects draft/deprecated lifecycleStatus and explicit empty pilotTeamIds for pilot
    assert.equal(
      QuickActivateModelGardenInputSchema.safeParse({
        publisher: 'google',
        modelSlug: 'gemini-4-neon',
        lifecycleStatus: 'draft',
      }).success,
      false,
    );
    assert.equal(
      QuickActivateModelGardenInputSchema.safeParse({
        publisher: 'google',
        modelSlug: 'gemini-4-neon',
        lifecycleStatus: 'pilot',
        pilotTeamIds: [],
      }).success,
      false,
    );

    const actionResp: QuickActivateModelGardenResponse =
      QuickActivateModelGardenResponseSchema.parse({
        ok: false,
        activated: false,
        probe: {
          ok: false,
          preFlightStatus: 'failed',
          canPublish: false,
          verificationToken: null,
          verificationExpiresAt: null,
          specFingerprint: 'abc123',
          testedAt: '2026-12-24T14:30:00Z',
          totalLatencyMs: 412,
          completedChecks: 3,
          totalChecks: 4,
          checks: [
            {
              id: 'gateway_probe',
              label: 'Through-Gateway probe',
              severity: 'critical',
              status: 'fail',
              detail: 'VERTEX_DATA_SHARING_REQUIRED',
            },
          ],
          detectedWireProtocol: 'anthropic',
          egressBoundary: 'in_perimeter_gcp',
          billingReconciliation: 'gcp_billing_export',
        },
        enablementActionRequired: {
          code: 'VERTEX_DATA_SHARING_REQUIRED',
          provider: 'ANTHROPIC',
          partnerServiceName: 'anthropic-917.cloudpartnerservices.goog',
          consoleEnableUrl: 'https://console.cloud.google.com/vertex-ai/model-garden',
          message: 'Enable Anthropic data sharing via setPublisherModelConfig.',
        },
      });
    assert.equal(actionResp.activated, false);
    assert.equal(actionResp.enablementActionRequired?.code, 'VERTEX_DATA_SHARING_REQUIRED');
  });

  it('supports modelGardenMaasOnly & canEnableModelGardenModels in OpsCapabilitiesSchema', () => {
    const baseCaps = {
      authMode: 'local_pilot' as const,
      seedMode: 'bootstrap' as const,
      enableGatewaySimulator: false,
      liveGatewayConnected: true,
      telemetrySource: 'sql' as const,
      socViewerEnabled: true,
      billingExportConfigured: false,
      selfServeInviteRequired: false,
      onboardingCompleted: true,
      activeIdpProvider: 'standalone_local' as const,
      oidcSsoReady: false,
      oidcProviderLabel: 'Local',
      unmappedUserPolicy: 'deny' as const,
      allowLocalSelfRegistration: false,
      bootstrapAdminRetired: false,
    };

    const legacy: OpsCapabilities = OpsCapabilitiesSchema.parse(baseCaps);
    assert.equal(legacy.modelGardenMaasOnly, undefined);
    assert.equal(legacy.canEnableModelGardenModels, undefined);

    const maasCaps: OpsCapabilities = OpsCapabilitiesSchema.parse({
      ...baseCaps,
      modelGardenMaasOnly: true,
      canEnableModelGardenModels: true,
    });
    assert.equal(maasCaps.modelGardenMaasOnly, true);
    assert.equal(maasCaps.canEnableModelGardenModels, true);
  });

  it('exports clean 1P-only Gemini bootstrap catalog without breaking canonical DEFAULT_MODEL_CATALOG', () => {
    assert.equal(DEFAULT_MODEL_CATALOG.length, 12);
    assert.equal(DEFAULT_1P_MODEL_CATALOG.length, 5);
    assert.deepEqual(DEFAULT_1P_GEMINI_MODELS, DEFAULT_1P_MODEL_CATALOG);
    assert.ok(DEFAULT_1P_MODEL_CATALOG.every((m) => m.provider === 'google'));
    assert.deepEqual(CORE_1P_GEMINI_MODEL_IDS, [
      'gemini-4-hydrogen',
      'gemini-helium',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
    ]);
  });

  it('tracks publisherId in MODEL_ROUTING_FIELDS and accepts errorCode/remediation on ModelLiveTestResponseSchema', () => {
    assert.ok(MODEL_ROUTING_FIELDS.includes('publisherId'));
    assert.equal(
      hasModelRoutingChanges(
        { provider: 'vertex_partner', publisherId: 'acme-a' },
        { publisherId: 'acme-b' },
      ),
      true,
    );
    assert.equal(
      hasModelRoutingChanges(
        { provider: 'vertex_partner', publisherId: 'acme-a' },
        { publisherId: 'acme-a' },
      ),
      false,
    );

    const parsed = ModelLiveTestResponseSchema.parse({
      ok: false,
      executionMode: 'live_gateway',
      modelId: 'claude-fable-5-2',
      requestedModel: 'claude-fable-5-2',
      servedModel: 'claude-fable-5-2',
      responseText: '',
      latencyMs: 95,
      httpStatus: 403,
      budgetAction: 'ALLOW',
      modelArmorVerdict: 'PASS',
      detectedFindings: [],
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costMicroUsd: 0,
        estimatedUsd: 0,
        cacheSavingsUsd: 0,
      },
      error: 'Access to this model requires data sharing to be enabled for publisher anthropic.',
      errorCode: 'VERTEX_DATA_SHARING_REQUIRED',
      remediation: 'Enable Anthropic data sharing via setPublisherModelConfig.',
    });
    assert.equal(parsed.errorCode, 'VERTEX_DATA_SHARING_REQUIRED');
    assert.ok(parsed.remediation?.includes('setPublisherModelConfig'));
  });
});
