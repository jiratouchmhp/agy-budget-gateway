import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  NO_DOWNGRADE_SENTINEL,
  computeCostBreakdown,
  containsEnvInterpolation,
  hasModelRoutingChanges,
  isForbiddenCustomHeaderName,
  isModelSelectableForRouting,
  resolveModelEffortLevels,
  SAFE_HTTP_HEADER_NAME_REGEX,
  validateModelApiBaseUrl,
  type EffortLevel,
  type ModelCandidateTestInput,
  type ModelCandidateTestResponse,
  type ModelCatalogEntry,
  type ModelDeploymentBackend,
  type ModelLifecycleStatus,
  type ModelOnboardingReadinessResponse,
  type ModelProvider,
  type ModelTier,
  type ModelWireProtocol,
  type ProviderCredential,
  type UpdateModelCatalogInput,
} from '@agy/shared';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDollarSign,
  Clock,
  Play,
  Plus,
  Power,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Tag,
  Trash2,
  TriangleAlert,
  Users,
  Waypoints,
} from 'lucide-react';
import { ApiError, getOpsSettings, getProviderCredentials, testCandidateModel, updateModel } from '../../../api/client';
import { Link, useRouter, type RouterValue } from '../../../router';
import { routeHref } from '../../../routes';
import { useSession } from '../../../session';
import { cn } from '../../../utils/cn';
import {
  formatDisplayCurrency,
  formatLatency,
  formatModelRate,
  formatProviderLabel,
  formatRelativeTime,
  formatTierLabel,
} from '../../../utils/format';
import { ToggleSwitch } from '../../settings/SettingsShared';
import { useToast } from '../../ToastProvider';
import { Legend, SplitBar } from '../../ui/Bars';
import { Chip } from '../../ui/Chip';
import { colorFor } from '../../ui/colors';
import { Dialog } from '../../ui/Dialog';
import { linkClass } from '../../ui/Page';
import { SearchableSelect } from '../../ui/SearchableSelect';
import {
  EnableModelGardenDialog,
  detectModelGardenEnablementAction,
  inferVertexPublisherSlug,
  parsePublisherAndSlug,
  type EnableModelGardenTarget,
} from '../EnableModelGardenDialog';
import type { ModelWizardTeamOption } from '../ModelOnboardingWizard';
import { CheckRow, extractCheckErrorCode, type RichCheck } from '../wizard/CheckRow';
import {
  AWS_BEDROCK_REGIONS,
  DEFAULT_API_VERSION,
  FORMAT_LABEL,
  VERTEX_DEDICATED_REGIONS,
  VERTEX_MAAS_REGIONS,
} from '../wizard/constants';
import {
  canonicalizeHeaderRows,
  formatCountdown,
  hashSecretFull,
  headersToRows,
  isCredentialExpired,
  isCredentialSelectable,
  normalizeDedicatedEndpointDns,
  parseExtraHeaders,
} from '../wizard/logic';
import { SecretInput } from '../wizard/parts';
import type { HeaderRow } from '../wizard/types';
import { DrawerSection } from './DrawerSection';
import { FallbackEditor } from './FallbackEditor';
import {
  ModelLimitsSection,
  findLimitProblems,
  focusLimitProblem,
  limitsDraftFromModel,
  limitsPatch,
  type ModelLimitsDraft,
} from './ModelLimitsSection';
import {
  ReasoningEffortSection,
  effortPayloadFromState,
  effortStateFromModel,
  type EffortMode,
} from './ReasoningEffortSection';
import {
  DEFAULT_TEST_PROMPT,
  backendName,
  backendOf,
  connectionHealthOf,
  egressOf,
  lifecycleOf,
  wireProtocolOf,
} from './modelText';

/** Auto-expands Connection & routing for drafts or unhealthy models; collapses healthy live models. */
export function shouldExpandConnectionByDefault(model: ModelCatalogEntry): boolean {
  if (lifecycleOf(model) === 'draft') return true;
  const health = connectionHealthOf(model);
  return health.label === 'Failed' || health.label === 'Drifted' || health.label === 'Unverified';
}

const TIERS: readonly ModelTier[] = ['flash_lite', 'flash', 'pro', 'frontier'];
const ALL_PROVIDERS: readonly ModelProvider[] = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'mistral',
  'deepseek',
  'qwen',
  'azure_openai',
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
  'custom_openai',
];
const BACKENDS: ReadonlyArray<{ id: ModelDeploymentBackend; label: string }> = [
  { id: 'vertex_model_garden_maas', label: 'Vertex AI Model Garden' },
  { id: 'vertex_dedicated_endpoint', label: 'Vertex AI dedicated endpoint' },
  { id: 'external_provider_key', label: 'External provider key' },
  { id: 'openai_compatible_custom', label: 'Custom OpenAI-compatible endpoint' },
];
const WIRE_PROTOCOLS: readonly ModelWireProtocol[] = ['genai', 'openai', 'anthropic'];

const cents = (usd: number) => formatDisplayCurrency(usd, { decimals: 4 });

type CacheWritePricingFields = {
  cacheWriteUsdPer1m?: number | null;
  cacheWriteEffectiveAt?: string | null;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(dateText: string): boolean {
  if (!ISO_DATE_RE.test(dateText)) return false;
  const parsed = new Date(`${dateText}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(dateText);
}

function formatCacheWriteDate(dateText: string): string | null {
  const day = dateText.trim().slice(0, 10);
  if (!isValidCalendarDate(day)) return null;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="ledger-label whitespace-normal">
        {label}
      </label>
      {children}
    </div>
  );
}

function SafeRoutingDefaultsLink({ children }: { children: ReactNode }) {
  let router: RouterValue | null = null;
  try {
    router = useRouter();
  } catch {
    router = null;
  }
  const to = { page: 'models' as const, view: 'routing' as const };
  if (router) {
    return (
      <Link to={to} data-testid="model-downgrade-routing-link" className={linkClass}>
        {children}
      </Link>
    );
  }
  return (
    <a href={routeHref(to)} data-testid="model-downgrade-routing-link" className={linkClass}>
      {children}
    </a>
  );
}

/** Builds the candidate connection-check payload when editing an existing catalog model. */
export function buildEditCandidateTestPayload(params: {
  model: ModelCatalogEntry;
  displayName: string;
  provider: ModelProvider;
  tier: ModelTier;
  deploymentBackend: ModelDeploymentBackend;
  wireProtocol: ModelWireProtocol;
  routingPatch: Partial<UpdateModelCatalogInput>;
  input: string;
  output: string;
  cached: string;
  thinking: string;
  longFrom: string;
  longTimes: string;
}): ModelCandidateTestInput & { allowExisting: true } {
  const { model, routingPatch } = params;
  return {
    modelId: model.modelId,
    displayName: params.displayName.trim() || model.displayName,
    provider: params.provider,
    publisherId: routingPatch.publisherId ?? null,
    tier: params.tier,
    deploymentBackend: params.deploymentBackend,
    wireProtocol: params.wireProtocol,
    upstreamModelId: routingPatch.upstreamModelId ?? null,
    vertexProject: routingPatch.vertexProject ?? null,
    vertexLocation: routingPatch.vertexLocation ?? null,
    vertexEndpointId: routingPatch.vertexEndpointId ?? null,
    apiBase: routingPatch.apiBase ?? null,
    apiVersion: routingPatch.apiVersion ?? null,
    awsRegion: routingPatch.awsRegion ?? null,
    extraHeaders: routingPatch.extraHeaders ?? null,
    authHeaderName: routingPatch.authHeaderName ?? null,
    authHeaderPrefix: routingPatch.authHeaderPrefix ?? null,
    allowKeylessAuth: Boolean(routingPatch.allowKeylessAuth),
    credentialId: routingPatch.credentialId ?? null,
    ...(routingPatch.inlineApiKey ? { inlineApiKey: routingPatch.inlineApiKey } : {}),
    inputUsdPer1m: Number(params.input) || 0,
    outputUsdPer1m: Number(params.output) || 0,
    cachedInputUsdPer1m: Number(params.cached) || 0,
    thinkingOutputUsdPer1m: Number(params.thinking) || 0,
    longContextThreshold: Math.round(Number(params.longFrom) || 1_000_000),
    longContextMultiplier: Math.max(1, Number(params.longTimes) || 1),
    allowExisting: true,
    probePrompt: DEFAULT_TEST_PROMPT,
  };
}

/** Everything about a model that an administrator can change, including connection & routing. */
export function ModelEditForm({
  model,
  models,
  teams = [],
  readiness,
  globalDowngradeModelId,
  globalFallbackModelIds,
  onSaving,
  onCanSaveChange,
  onSaved,
  onDelete,
}: {
  model: ModelCatalogEntry;
  models: readonly ModelCatalogEntry[];
  teams?: readonly ModelWizardTeamOption[];
  readiness?: ModelOnboardingReadinessResponse | null;
  globalDowngradeModelId?: string | null;
  globalFallbackModelIds?: readonly string[];
  onSaving: (saving: boolean) => void;
  onCanSaveChange?: (canSave: boolean) => void;
  onSaved: () => Promise<void>;
  onDelete: () => void;
}) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const lifecycle = lifecycleOf(model);
  const initialBackend = backendOf(model);

  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [keysAllowed, setKeysAllowed] = useState(Boolean(capabilities.allowManagedVaultApiKeys ?? true));
  const [enableTarget, setEnableTarget] = useState<EnableModelGardenTarget | null>(null);
  const [loadedGlobalDowngradeId, setLoadedGlobalDowngradeId] = useState<string | null>(
    globalDowngradeModelId ?? null,
  );
  const [loadedGlobalFallbackIds, setLoadedGlobalFallbackIds] = useState<readonly string[]>(
    globalFallbackModelIds ?? [],
  );

  const savedCacheWrite = model as ModelCatalogEntry & CacheWritePricingFields;
  const initialCacheWriteUsd =
    typeof savedCacheWrite.cacheWriteUsdPer1m === 'number' && Number.isFinite(savedCacheWrite.cacheWriteUsdPer1m)
      ? String(savedCacheWrite.cacheWriteUsdPer1m)
      : '';
  const initialCacheWriteDate =
    typeof savedCacheWrite.cacheWriteEffectiveAt === 'string' &&
    isValidCalendarDate(savedCacheWrite.cacheWriteEffectiveAt.trim().slice(0, 10))
      ? savedCacheWrite.cacheWriteEffectiveAt.trim().slice(0, 10)
      : '';

  const [form, setForm] = useState({
    displayName: model.displayName,
    tier: model.tier,
    enabled: model.enabled,
    input: String(model.inputUsdPer1m),
    output: String(model.outputUsdPer1m),
    cached: String(model.cachedInputUsdPer1m),
    thinking: String(model.thinkingOutputUsdPer1m),
    cacheWriteUsd: initialCacheWriteUsd,
    cacheWriteEffectiveAt: initialCacheWriteDate,
    longFrom: String(model.longContextThreshold),
    longTimes: String(model.longContextMultiplier),
    cheaper: model.downgradeTargetModelId ?? '',
    deprecated: lifecycle === 'deprecated',
    notice: model.deprecationNotice ?? '',
    replacement: model.replacementModelId ?? '',
    // Connection & Routing fields
    deploymentBackend: initialBackend,
    provider: model.provider,
    publisherId:
      model.publisherId ??
      (initialBackend === 'vertex_model_garden_maas'
        ? parsePublisherAndSlug({
            provider: model.provider,
            upstreamModelId: model.upstreamModelId,
            modelId: model.modelId,
          }).publisher
        : ''),
    wireProtocol: wireProtocolOf(model),
    upstreamModelId: model.upstreamModelId ?? '',
    vertexProject: model.vertexProject ?? '',
    vertexLocation: model.vertexLocation ?? '',
    vertexEndpointId: model.vertexEndpointId ?? '',
    apiBase: model.apiBase ?? '',
    apiVersion: model.apiVersion ?? '',
    awsRegion: model.awsRegion ?? '',
    credentialId: model.credentialId ?? '',
    inlineApiKey: '',
    authHeaderName: model.authHeaderName ?? '',
    authHeaderPrefix: model.authHeaderPrefix ?? '',
    allowKeylessAuth: Boolean(model.allowKeylessAuth),
    pilotTeamIds: [...(model.pilotTeamIds ?? [])],
    complianceAcknowledged: Boolean(model.complianceApprovedAt),
  });
  const [extraHeaders, setExtraHeaders] = useState<HeaderRow[]>(() => headersToRows(model.extraHeaders));
  const [fallbacks, setFallbacks] = useState<string[]>((model.fallbackModelIds ?? []).filter((id) => id !== model.modelId));
  const initialEffortState = useMemo(
    () =>
      effortStateFromModel(
        model.effortLevels,
        resolveModelEffortLevels({
          modelId: model.modelId,
          provider: model.provider,
          tier: model.tier,
          effortLevels: null,
        }),
      ),
    [model.modelId, model.provider, model.tier, model.effortLevels],
  );
  const [effortMode, setEffortMode] = useState<EffortMode>(initialEffortState.mode);
  const [customEffortLevels, setCustomEffortLevels] = useState<EffortLevel[]>(initialEffortState.customLevels);
  const [limits, setLimits] = useState<ModelLimitsDraft>(() => limitsDraftFromModel(model));
  const [showLimitProblems, setShowLimitProblems] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downgradeConflict, setDowngradeConflict] = useState<string | null>(null);

  // Inline connection test state (required before saving routing edits or enabling unverified live models)
  const [editingConnection, setEditingConnection] = useState<boolean>(() =>
    shouldExpandConnectionByDefault(model),
  );
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelCandidateTestResponse | null>(null);
  const [testedSpec, setTestedSpec] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const set = (change: Partial<typeof form>) => setForm((f) => ({ ...f, ...change }));

  useEffect(() => {
    if (modelGardenMaasOnly) {
      setCredentials([]);
      return () => {
        setForm((f) => ({ ...f, inlineApiKey: '' }));
      };
    }
    let active = true;
    getProviderCredentials()
      .then((res) => {
        if (!active) return;
        setCredentials(res.credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'));
        setKeysAllowed(res.allowManagedVaultApiKeys);
      })
      .catch(() => {});
    return () => {
      active = false;
      setForm((f) => ({ ...f, inlineApiKey: '' }));
    };
  }, [modelGardenMaasOnly]);

  useEffect(() => {
    if (globalDowngradeModelId !== undefined || globalFallbackModelIds !== undefined) {
      setLoadedGlobalDowngradeId(globalDowngradeModelId ?? null);
      setLoadedGlobalFallbackIds(globalFallbackModelIds ?? []);
      return;
    }
    let active = true;
    getOpsSettings()
      .then((ops) => {
        if (!active) return;
        setLoadedGlobalDowngradeId(ops.defaultDowngradeModelId ?? null);
        setLoadedGlobalFallbackIds(ops.defaultFallbackModelIds ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [globalDowngradeModelId, globalFallbackModelIds]);

  const availableBackends = useMemo(() => {
    if (!modelGardenMaasOnly) return BACKENDS;
    const maas = BACKENDS.filter((b) => b.id === 'vertex_model_garden_maas');
    if (initialBackend !== 'vertex_model_garden_maas') {
      const existing = BACKENDS.find((b) => b.id === initialBackend);
      if (existing) return [existing, ...maas];
    }
    return maas;
  }, [modelGardenMaasOnly, initialBackend]);

  const allowPrivateVpc = Boolean(readiness?.allowPrivateVpcEndpoints ?? capabilities.allowPrivateVpcEndpoints);
  const allowedPrivateHosts = capabilities.allowedPrivateEndpointHosts;

  const isExternalBackend =
    form.deploymentBackend === 'external_provider_key' ||
    form.deploymentBackend === 'openai_compatible_custom';
  const isDedicatedBackend = form.deploymentBackend === 'vertex_dedicated_endpoint';
  const isKeyless = form.deploymentBackend === 'openai_compatible_custom' && form.allowKeylessAuth;

  const selectableCredentials = useMemo(() => {
    const valid = credentials.filter((c) => isCredentialSelectable(c, form.provider, keysAllowed));
    const currentBound = form.credentialId
      ? credentials.find((c) => c.credentialId === form.credentialId)
      : null;
    if (currentBound && !valid.some((c) => c.credentialId === currentBound.credentialId)) {
      return [currentBound, ...valid];
    }
    return valid;
  }, [credentials, form.provider, form.credentialId, keysAllowed]);

  const selectedCredential = useMemo(
    () => credentials.find((c) => c.credentialId === form.credentialId) ?? null,
    [credentials, form.credentialId],
  );

  const parsedHeaders = useMemo(() => parseExtraHeaders(extraHeaders), [extraHeaders]);

  const routingPatch = useMemo<Partial<UpdateModelCatalogInput>>(
    () => ({
      deploymentBackend: form.deploymentBackend,
      provider: form.provider,
      publisherId:
        form.deploymentBackend === 'vertex_model_garden_maas'
          ? form.publisherId.trim() || inferVertexPublisherSlug(form.provider)
          : form.publisherId.trim() || null,
      wireProtocol: form.wireProtocol,
      upstreamModelId: form.upstreamModelId.trim() || null,
      vertexProject: isExternalBackend ? null : form.vertexProject.trim() || null,
      vertexLocation: isExternalBackend ? null : form.vertexLocation.trim() || null,
      vertexEndpointId: isDedicatedBackend ? form.vertexEndpointId.trim() || null : null,
      apiBase: isExternalBackend
        ? form.apiBase.trim() || null
        : isDedicatedBackend
          ? normalizeDedicatedEndpointDns(form.apiBase) || null
          : null,
      apiVersion: isExternalBackend && form.provider === 'azure_openai' ? form.apiVersion.trim() || null : null,
      awsRegion: isExternalBackend && form.provider === 'aws_bedrock' ? form.awsRegion.trim() || null : null,
      credentialId: isExternalBackend && !isKeyless ? form.credentialId.trim() || null : null,
      extraHeaders: isExternalBackend ? parsedHeaders.headers : null,
      authHeaderName: isExternalBackend ? form.authHeaderName.trim() || null : null,
      authHeaderPrefix: isExternalBackend && form.authHeaderPrefix !== '' ? form.authHeaderPrefix : null,
      allowKeylessAuth: isKeyless,
      ...(isExternalBackend && !isKeyless && keysAllowed && form.inlineApiKey.trim()
        ? { inlineApiKey: form.inlineApiKey.trim() }
        : {}),
    }),
    [form, isExternalBackend, isDedicatedBackend, isKeyless, parsedHeaders.headers, keysAllowed],
  );

  const routingChanged = useMemo(() => hasModelRoutingChanges(model, routingPatch), [model, routingPatch]);
  const enablingUnverified =
    !model.enabled &&
    form.enabled &&
    (model.lastLiveTestStatus !== 'passed' || model.routeSyncStatus === 'drift_missing_in_gateway');

  const requiresConnectionTest = lifecycle !== 'draft' && (routingChanged || enablingUnverified);

  const routingFingerprint = useMemo(
    () =>
      JSON.stringify([
        model.modelId,
        routingPatch.deploymentBackend,
        routingPatch.provider,
        routingPatch.publisherId ?? '',
        routingPatch.wireProtocol,
        routingPatch.upstreamModelId ?? '',
        routingPatch.vertexProject ?? '',
        routingPatch.vertexLocation ?? '',
        routingPatch.vertexEndpointId ?? '',
        routingPatch.apiBase ?? '',
        routingPatch.apiVersion ?? '',
        routingPatch.awsRegion ?? '',
        routingPatch.credentialId ?? '',
        canonicalizeHeaderRows(extraHeaders),
        routingPatch.authHeaderName ?? '',
        routingPatch.authHeaderPrefix ?? '',
        Boolean(routingPatch.allowKeylessAuth),
        hashSecretFull(form.inlineApiKey.trim()),
      ]),
    [model.modelId, routingPatch, extraHeaders, form.inlineApiKey],
  );

  const testStale = Boolean(testedSpec && testedSpec !== routingFingerprint);
  const expiresAt = testResult?.verificationExpiresAt ?? null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const remainingSec = Number.isFinite(expiresMs) ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000)) : 0;
  const testExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;

  const connectionTestPassed = Boolean(
    testResult &&
      !testStale &&
      !testExpired &&
      testResult.preFlightStatus === 'completed' &&
      testResult.verificationToken,
  );

  useEffect(() => {
    if (!expiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  const needsComplianceAck =
    lifecycle !== 'draft' &&
    isExternalBackend &&
    egressOf(model) !== 'external_egress' &&
    !model.complianceApprovedAt;
  const pilotMissingTeams = lifecycle === 'pilot' && form.pilotTeamIds.length === 0;
  const customEffortEmpty = effortMode === 'custom' && customEffortLevels.length === 0;
  const limitsChange = limitsPatch(model, limits);
  const limitProblems = findLimitProblems(limits, model.detectedLimits);
  // Same rule as the server: a saved pair that does not fit must not stop other changes.
  const limitsWrong =
    ('contextWindowTokens' in limitsChange || 'maxOutputTokens' in limitsChange) &&
    Boolean(limitProblems.contextSize || limitProblems.longestAnswer);

  const autoDetectedEffort = useMemo(
    () =>
      resolveModelEffortLevels({
        modelId: model.modelId,
        provider: form.provider,
        tier: form.tier,
        effortLevels: null,
      }),
    [model.modelId, form.provider, form.tier],
  );

  const canSave =
    !pilotMissingTeams &&
    !customEffortEmpty &&
    (!requiresConnectionTest || (connectionTestPassed && (!needsComplianceAck || form.complianceAcknowledged)));

  useEffect(() => {
    onCanSaveChange?.(canSave);
  }, [canSave, onCanSaveChange]);

  function validateRoutingFields(): string | null {
    if (isDedicatedBackend && form.vertexLocation.trim().toLowerCase() === 'global') {
      return 'Dedicated Vertex AI endpoints require a regional location (not global).';
    }
    if (isDedicatedBackend && !form.vertexEndpointId.trim()) {
      return 'Enter the Vertex AI endpoint ID.';
    }
    if ((isExternalBackend || isDedicatedBackend) && form.apiBase.trim()) {
      const candidate = isDedicatedBackend ? normalizeDedicatedEndpointDns(form.apiBase) : form.apiBase.trim();
      const check = validateModelApiBaseUrl(candidate, {
        allowPrivateVpc,
        allowedPrivateHosts,
      });
      if (!check.ok) return check.error;
    }
    if (isExternalBackend) {
      if (!isKeyless && selectedCredential && (selectedCredential.status === 'disabled' || isCredentialExpired(selectedCredential))) {
        return 'The selected provider key is disabled or expired. Pick an active key.';
      }
      if (parsedHeaders.error) return parsedHeaders.error;
      const authName = form.authHeaderName.trim();
      if (authName) {
        if (containsEnvInterpolation(authName) || !SAFE_HTTP_HEADER_NAME_REGEX.test(authName) || isForbiddenCustomHeaderName(authName)) {
          return 'Custom auth header name is invalid or uses a reserved header.';
        }
      }
      if (form.authHeaderPrefix && (containsEnvInterpolation(form.authHeaderPrefix) || /[\r\n\0]/.test(form.authHeaderPrefix))) {
        return 'Custom auth header prefix is invalid.';
      }
    }
    return null;
  }

  async function runConnectionCheck() {
    setTestError(null);
    const problem = validateRoutingFields();
    if (problem) {
      setTestError(problem);
      return;
    }
    setTesting(true);
    try {
      const res = await testCandidateModel({
        ...buildEditCandidateTestPayload({
          model,
          displayName: form.displayName,
          provider: form.provider,
          tier: form.tier,
          deploymentBackend: form.deploymentBackend,
          wireProtocol: form.wireProtocol,
          routingPatch,
          input: form.input,
          output: form.output,
          cached: form.cached,
          thinking: form.thinking,
          longFrom: form.longFrom,
          longTimes: form.longTimes,
        }),
        allowExisting: true,
      });
      setTestResult(res);
      setTestedSpec(routingFingerprint);
      setNowMs(Date.now());
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'The connection check could not run.');
      setTestResult(null);
      setTestedSpec(null);
    } finally {
      setTesting(false);
    }
  }

  const sample = useMemo(
    () =>
      computeCostBreakdown({
        modelId: model.modelId,
        inputTokens: 100_000,
        cachedTokens: 50_000,
        outputTokens: 4_000,
        thinkingTokens: 0,
        pricingEntry: {
          inputUsdPer1m: Number(form.input) || 0,
          outputUsdPer1m: Number(form.output) || 0,
          cachedInputUsdPer1m: Number(form.cached) || 0,
          thinkingOutputUsdPer1m: Number(form.thinking) || 0,
          longContextThreshold: Number(form.longFrom) || 1_000_000,
          longContextMultiplier: Math.max(1, Number(form.longTimes) || 1),
        },
      }),
    [model.modelId, form.input, form.output, form.cached, form.thinking, form.longFrom, form.longTimes],
  );
  const parts = [
    { id: 'input', label: 'Input', value: sample.inputCostUsd },
    { id: 'cached', label: 'Cached', value: sample.cachedInputCostUsd },
    { id: 'output', label: 'Output', value: sample.outputCostUsd },
  ].map((p) => ({ ...p, color: colorFor('kind', p.id), display: cents(p.value) }));

  const cacheWriteSummary = useMemo(() => {
    const text = form.cacheWriteUsd.trim();
    if (!text) return null;
    const usd = Number(text);
    if (!Number.isFinite(usd) || usd < 0 || usd > 10_000) return null;
    const dateLabel = form.cacheWriteEffectiveAt.trim()
      ? formatCacheWriteDate(form.cacheWriteEffectiveAt)
      : null;
    return dateLabel
      ? `Cache writes: ${formatModelRate(usd)} / 1M from ${dateLabel}.`
      : `Cache writes: ${formatModelRate(usd)} / 1M.`;
  }, [form.cacheWriteUsd, form.cacheWriteEffectiveAt]);

  async function commitSave(force = false) {
    setError(null);
    const routingProblem = validateRoutingFields();
    if (routingProblem) {
      setError(routingProblem);
      return;
    }
    if (pilotMissingTeams) {
      setError('Select at least one team for this pilot model.');
      return;
    }
    if (customEffortEmpty) {
      setError('Select at least one reasoning effort level, or choose Off.');
      return;
    }
    if (limitsWrong) {
      setShowLimitProblems(true);
      focusLimitProblem(limitProblems);
      return;
    }
    const cacheWritePatch: CacheWritePricingFields = {};
    const cacheWriteUsdText = form.cacheWriteUsd.trim();
    if (cacheWriteUsdText !== initialCacheWriteUsd) {
      if (!cacheWriteUsdText) {
        cacheWritePatch.cacheWriteUsdPer1m = null;
      } else {
        const parsed = Number(cacheWriteUsdText);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
          setError('Enter a cache write price from 0 to 10,000 USD per 1M tokens.');
          return;
        }
        cacheWritePatch.cacheWriteUsdPer1m = parsed;
      }
    }
    const cacheWriteDateText = form.cacheWriteEffectiveAt.trim();
    if (cacheWriteDateText !== initialCacheWriteDate) {
      if (!cacheWriteDateText) {
        cacheWritePatch.cacheWriteEffectiveAt = null;
      } else {
        if (!isValidCalendarDate(cacheWriteDateText)) {
          setError('Enter a valid cache write start date.');
          return;
        }
        cacheWritePatch.cacheWriteEffectiveAt = `${cacheWriteDateText}T00:00:00Z`;
      }
    }
    if (requiresConnectionTest && !connectionTestPassed) {
      setError('Run and pass the connection check before saving routing changes to a live model.');
      return;
    }
    if (needsComplianceAck && !form.complianceAcknowledged) {
      setError('Acknowledge external egress compliance before saving.');
      return;
    }

    onSaving(true);
    try {
      const next: ModelLifecycleStatus =
        lifecycle === 'draft'
          ? 'draft'
          : form.deprecated
            ? 'deprecated'
            : lifecycle === 'pilot'
              ? 'pilot'
              : 'active';

      const payload: UpdateModelCatalogInput = {
        displayName: form.displayName.trim(),
        tier: form.tier,
        enabled: lifecycle === 'draft' ? false : form.enabled,
        inputUsdPer1m: Number(form.input),
        outputUsdPer1m: Number(form.output),
        cachedInputUsdPer1m: Number(form.cached),
        thinkingOutputUsdPer1m: Number(form.thinking),
        longContextThreshold: Math.round(Number(form.longFrom) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(form.longTimes) || 1),
        downgradeTargetModelId: form.cheaper.trim() || null,
        fallbackModelIds: fallbacks.length > 0 ? fallbacks : null,
        effortLevels: effortPayloadFromState({
          mode: effortMode,
          customLevels: customEffortLevels,
        }),
        ...limitsChange,
        lifecycleStatus: next,
        deprecationNotice: next === 'deprecated' ? form.notice.trim() || null : null,
        replacementModelId: next === 'deprecated' ? form.replacement.trim() || null : null,
        ...(lifecycle === 'pilot' ? { pilotTeamIds: form.pilotTeamIds } : {}),
        ...(routingChanged || lifecycle === 'draft' ? routingPatch : {}),
        ...(isExternalBackend && !isKeyless && selectedCredential
          ? { credentialName: selectedCredential.name }
          : isExternalBackend && isKeyless
            ? { credentialName: null }
            : {}),
        ...(requiresConnectionTest && testResult?.verificationToken
          ? { verificationToken: testResult.verificationToken }
          : {}),
        ...(needsComplianceAck ? { complianceAcknowledged: true } : {}),
      };

      Object.assign(payload, cacheWritePatch);
      await updateModel(model.modelId, payload, force ? { force: true } : undefined);
      set({ inlineApiKey: '' });
      setDowngradeConflict(null);
      pushToast({
        variant: 'success',
        title: `Saved ${form.displayName.trim() || model.displayName}`,
        description:
          lifecycle === 'draft'
            ? 'Draft settings updated. Run the draft check when ready to publish.'
            : 'Model configuration takes effect within 15 seconds.',
      });
      await onSaved();
    } catch (err) {
      if (!force && err instanceof ApiError && err.status === 409 && err.code === 'DOWNGRADE_TARGET_IN_USE') {
        setDowngradeConflict(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Could not save the model.');
      }
    } finally {
      onSaving(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    await commitSave(false);
  }

  const price = (id: string, label: string, key: 'input' | 'output' | 'cached' | 'thinking') => (
    <Field id={id} label={label}>
      <input
        id={id}
        data-testid={id}
        type="number"
        step="0.001"
        min="0"
        required
        value={form[key]}
        onChange={(e) => set({ [key]: e.target.value })}
        className="ledger-input font-mono-tabular"
      />
    </Field>
  );

  const routableOthers = useMemo(
    () => models.filter((m) => m.modelId !== model.modelId && isModelSelectableForRouting(m)),
    [models, model.modelId],
  );
  const currentCheaperEntry =
    form.cheaper && form.cheaper !== NO_DOWNGRADE_SENTINEL
      ? models.find((m) => m.modelId === form.cheaper && !routableOthers.some((o) => o.modelId === m.modelId))
      : null;
  const effectiveGlobalDowngradeId =
    globalDowngradeModelId !== undefined ? globalDowngradeModelId : loadedGlobalDowngradeId;
  const globalDowngradeName = useMemo(() => {
    if (!effectiveGlobalDowngradeId) return null;
    return models.find((m) => m.modelId === effectiveGlobalDowngradeId)?.displayName ?? effectiveGlobalDowngradeId;
  }, [effectiveGlobalDowngradeId, models]);
  const globalFallbackNames = useMemo(() => {
    const ids = globalFallbackModelIds !== undefined ? globalFallbackModelIds : loadedGlobalFallbackIds;
    const byId = new Map(models.map((m) => [m.modelId, m.displayName]));
    return ids.filter((id) => id !== model.modelId).map((id) => byId.get(id) ?? id);
  }, [globalFallbackModelIds, loadedGlobalFallbackIds, models, model.modelId]);
  const currentReplacementEntry = form.replacement
    ? models.find((m) => m.modelId === form.replacement && !routableOthers.some((o) => o.modelId === m.modelId))
    : null;

  const health = connectionHealthOf(model);
  const connectionExpanded = editingConnection || requiresConnectionTest || routingChanged;
  const connectionRegionSummary = isExternalBackend
    ? form.provider === 'aws_bedrock'
      ? form.awsRegion.trim() || 'us-east-1'
      : form.apiBase.trim() || formatProviderLabel(form.provider)
    : form.vertexLocation.trim() || 'global';
  const connectionBackendLabel =
    BACKENDS.find((b) => b.id === form.deploymentBackend)?.label ?? backendName(model);
  const connectionVerifiedLabel =
    health.label === 'Connected' ? 'Verified' : health.label;
  const regionListId = `edit-region-list-${model.modelId}`;
  const regionOptions = isDedicatedBackend ? VERTEX_DEDICATED_REGIONS : VERTEX_MAAS_REGIONS;

  return (
    <>
      <form id="model-editor-form" onSubmit={(e) => void save(e)} className="space-y-4">
        {error ? (
          <div role="alert" className="rounded-xl bg-bad-soft px-3.5 py-2.5 text-body text-bad">
            {error}
          </div>
        ) : null}

        <DrawerSection icon={Tag} title="Name">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field id="model-name-input" label="Display name">
              <input
                id="model-name-input"
                data-testid="model-name-input"
                type="text"
                required
                value={form.displayName}
                onChange={(e) => set({ displayName: e.target.value })}
                className="ledger-input"
              />
            </Field>
            <Field id="model-tier-select" label="Tier">
              <select
                id="model-tier-select"
                value={form.tier}
                onChange={(e) => set({ tier: e.target.value as ModelTier })}
                className="ledger-input"
              >
                {TIERS.map((t) => (
                  <option key={t} value={t}>
                    {formatTierLabel(t)}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </DrawerSection>

        <ReasoningEffortSection
          mode={effortMode}
          customLevels={customEffortLevels}
          autoDetectedLevels={autoDetectedEffort}
          onModeChange={(nextMode) => {
            setEffortMode(nextMode);
            if (nextMode === 'custom' && customEffortLevels.length === 0) {
              setCustomEffortLevels(
                autoDetectedEffort.length > 0 ? [...autoDetectedEffort] : ['low', 'medium', 'high'],
              );
            }
          }}
          onCustomLevelsChange={setCustomEffortLevels}
        />

        <ModelLimitsSection
          draft={limits}
          detected={model.detectedLimits}
          showProblems={showLimitProblems && limitsWrong}
          onChange={(change) => setLimits((prev) => ({ ...prev, ...change }))}
          onLeave={() => setShowLimitProblems(limitsWrong)}
        />

        <DrawerSection
          icon={Waypoints}
          title="Connection & routing"
          info={
            lifecycle === 'draft'
              ? 'Repair routing or credentials freely on drafts. Run the connection check above once ready to publish.'
              : 'Editing routing or authentication on a live model requires passing the live connection check before saving.'
          }
          testId="model-connection-routing-section"
        >
          <div className="space-y-4">
            <div
              data-testid="model-connection-summary"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-line bg-paper p-3 text-small"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-tabular text-small font-semibold break-all text-ink">
                    {model.modelId}
                  </span>
                  <Chip tone={health.tone}>{connectionVerifiedLabel}</Chip>
                </div>
                <p className="mt-1 text-caption text-mid">
                  {connectionBackendLabel} · <span className="font-mono-tabular">{connectionRegionSummary}</span> · {connectionVerifiedLabel}
                  {model.lastLiveTestAt ? (
                    <span className="text-muted">
                      {' '}
                      ({formatRelativeTime(model.lastLiveTestAt)}
                      {typeof model.lastLiveTestLatencyMs === 'number'
                        ? `, ${formatLatency(model.lastLiveTestLatencyMs)}`
                        : ''}
                      )
                    </span>
                  ) : null}
                </p>
              </div>
              {!requiresConnectionTest && !routingChanged ? (
                <button
                  type="button"
                  data-testid="btn-toggle-edit-connection"
                  aria-expanded={connectionExpanded}
                  onClick={() => setEditingConnection((prev) => !prev)}
                  className="ledger-btn-secondary ledger-btn-sm shrink-0 whitespace-nowrap"
                >
                  {connectionExpanded ? (
                    <>
                      <ChevronUp className="size-3.5" aria-hidden="true" />
                      Hide details
                    </>
                  ) : (
                    <>
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                      Edit connection
                    </>
                  )}
                </button>
              ) : null}
              {model.lastLiveTestError ? (
                <div className="w-full rounded-lg bg-bad-soft px-3 py-2 text-caption text-bad">
                  <p className="font-medium">{model.lastLiveTestError}</p>
                  {model.lastLiveTestRemediation ? (
                    <p className="mt-1 text-ink">
                      <span className="font-semibold">Recommended action: </span>
                      {model.lastLiveTestRemediation}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            {connectionExpanded ? (
              <div data-testid="model-connection-fields" className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Field id="model-backend-select" label="Backend">
                <select
                  id="model-backend-select"
                  data-testid="model-backend-select"
                  disabled={modelGardenMaasOnly && initialBackend !== 'vertex_model_garden_maas'}
                  value={form.deploymentBackend}
                  onChange={(e) => {
                    const nextBackend = e.target.value as ModelDeploymentBackend;
                    const nextExternal =
                      nextBackend === 'external_provider_key' || nextBackend === 'openai_compatible_custom';
                    set({
                      deploymentBackend: nextBackend,
                      ...(nextBackend === 'openai_compatible_custom' ? { provider: 'custom_openai' } : {}),
                      ...(nextBackend === 'vertex_model_garden_maas'
                        ? {
                            publisherId: parsePublisherAndSlug({
                              provider: form.provider,
                              upstreamModelId: form.upstreamModelId,
                              modelId: model.modelId,
                            }).publisher,
                          }
                        : {}),
                      ...(!nextExternal ? { credentialId: '', inlineApiKey: '', allowKeylessAuth: false } : {}),
                      ...(nextBackend !== 'openai_compatible_custom' ? { allowKeylessAuth: false } : {}),
                      ...(nextBackend === 'vertex_dedicated_endpoint' && form.vertexLocation === 'global'
                        ? { vertexLocation: readiness?.defaultGcpRegion !== 'global' ? (readiness?.defaultGcpRegion ?? 'us-central1') : 'us-central1' }
                        : {}),
                    });
                  }}
                  className="ledger-input disabled:bg-well disabled:text-mid"
                >
                  {availableBackends.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                    </option>
                  ))}
                </select>
              </Field>

              <Field id="model-provider-select" label="Provider">
                <select
                  id="model-provider-select"
                  data-testid="model-provider-select"
                  value={form.provider}
                  onChange={(e) => {
                    const nextProvider = e.target.value as ModelProvider;
                    const matchingCred = credentials.find((c) => isCredentialSelectable(c, nextProvider, keysAllowed));
                    set({
                      provider: nextProvider,
                      ...(form.deploymentBackend === 'vertex_model_garden_maas'
                        ? { publisherId: inferVertexPublisherSlug(nextProvider) }
                        : {}),
                      ...(isExternalBackend
                        ? {
                            credentialId: matchingCred?.credentialId ?? '',
                            apiBase: matchingCred?.apiBase ?? '',
                            apiVersion:
                              nextProvider === 'azure_openai'
                                ? (matchingCred?.apiVersion ?? DEFAULT_API_VERSION)
                                : '',
                            awsRegion: nextProvider === 'aws_bedrock' ? form.awsRegion || 'us-east-1' : '',
                            inlineApiKey: '',
                          }
                        : {}),
                    });
                  }}
                  className="ledger-input"
                >
                  {ALL_PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {formatProviderLabel(p)}
                    </option>
                  ))}
                </select>
              </Field>

              <Field id="model-upstream-input" label="Upstream model ID">
                <input
                  id="model-upstream-input"
                  data-testid="model-upstream-input"
                  type="text"
                  spellCheck={false}
                  value={form.upstreamModelId}
                  onChange={(e) => {
                    const nextUpstream = e.target.value;
                    set({
                      upstreamModelId: nextUpstream,
                      ...(form.deploymentBackend === 'vertex_model_garden_maas'
                        ? {
                            publisherId: parsePublisherAndSlug({
                              provider: form.provider,
                              upstreamModelId: nextUpstream,
                              modelId: model.modelId,
                            }).publisher,
                          }
                        : {}),
                    });
                  }}
                  className="ledger-input font-mono-tabular"
                />
              </Field>

              <Field id="model-wire-protocol-select" label="API format">
                <select
                  id="model-wire-protocol-select"
                  data-testid="model-wire-protocol-select"
                  value={form.wireProtocol}
                  onChange={(e) => set({ wireProtocol: e.target.value as ModelWireProtocol })}
                  className="ledger-input"
                >
                  {WIRE_PROTOCOLS.map((wp) => (
                    <option key={wp} value={wp}>
                      {FORMAT_LABEL[wp]}
                    </option>
                  ))}
                </select>
              </Field>

              {!isExternalBackend ? (
                <>
                  <Field id="model-vertex-project" label="Google Cloud project">
                    <input
                      id="model-vertex-project"
                      data-testid="model-vertex-project"
                      type="text"
                      spellCheck={false}
                      placeholder={readiness?.defaultGcpProjectId ?? 'my-project'}
                      value={form.vertexProject}
                      onChange={(e) => set({ vertexProject: e.target.value })}
                      className="ledger-input font-mono-tabular"
                    />
                  </Field>
                  <Field id="model-vertex-location" label="Region">
                    <input
                      id="model-vertex-location"
                      data-testid="model-vertex-location"
                      type="text"
                      list={regionListId}
                      spellCheck={false}
                      placeholder={isDedicatedBackend ? 'us-central1' : 'global'}
                      value={form.vertexLocation}
                      onChange={(e) => set({ vertexLocation: e.target.value })}
                      className="ledger-input font-mono-tabular"
                    />
                    <datalist id={regionListId}>
                      {regionOptions.map((r) => (
                        <option key={r} value={r} />
                      ))}
                    </datalist>
                  </Field>
                  {isDedicatedBackend ? (
                    <>
                      <Field id="model-vertex-endpoint-id" label="Endpoint ID">
                        <input
                          id="model-vertex-endpoint-id"
                          data-testid="model-vertex-endpoint-id"
                          type="text"
                          spellCheck={false}
                          value={form.vertexEndpointId}
                          onChange={(e) => set({ vertexEndpointId: e.target.value })}
                          className="ledger-input font-mono-tabular"
                        />
                      </Field>
                      <Field id="model-dedicated-dns-input" label="Dedicated endpoint DNS">
                        <input
                          id="model-dedicated-dns-input"
                          data-testid="model-dedicated-dns-input"
                          type="text"
                          spellCheck={false}
                          placeholder="https://12345.us-central1-999.prediction.vertexai.goog"
                          value={form.apiBase}
                          onChange={(e) => set({ apiBase: e.target.value })}
                          className="ledger-input font-mono-tabular"
                        />
                      </Field>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  {form.deploymentBackend === 'openai_compatible_custom' ? (
                    <div className="sm:col-span-2 flex items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3 py-2">
                      <div>
                        <p className="text-small font-medium text-ink">Keyless internal VPC endpoint</p>
                        <p className="text-caption text-muted">
                          Send requests without an API key (for internal vLLM, SGLang, Ollama, or PSC servers).
                        </p>
                      </div>
                      <ToggleSwitch
                        id="model-edit-keyless-toggle"
                        testId="model-edit-keyless-toggle"
                        label="Keyless internal VPC endpoint"
                        checked={form.allowKeylessAuth}
                        onChange={(allowKeylessAuth) =>
                          set({
                            allowKeylessAuth,
                            ...(allowKeylessAuth ? { credentialId: '', inlineApiKey: '' } : {}),
                          })
                        }
                      />
                    </div>
                  ) : null}

                  {!isKeyless ? (
                    <div className="sm:col-span-2">
                      <Field id="model-credential-select" label="Provider key">
                        <SearchableSelect
                          id="model-credential-select"
                          testId="model-credential-select"
                          ariaLabel="Provider key"
                          value={form.credentialId}
                          searchPlaceholder="Search provider keys..."
                          onChange={(nextId) => {
                            const chosen = credentials.find((c) => c.credentialId === nextId);
                            set({
                              credentialId: nextId,
                              inlineApiKey: '',
                              apiBase: chosen?.apiBase ?? '',
                              ...(form.provider === 'azure_openai'
                                ? { apiVersion: chosen?.apiVersion ?? form.apiVersion }
                                : {}),
                            });
                          }}
                          options={[
                            { value: '', label: 'None' },
                            ...selectableCredentials.map((c) => {
                              const expired = isCredentialExpired(c);
                              const disabled = c.status === 'disabled';
                              const suffix = expired ? ' · expired' : disabled ? ' · disabled' : '';
                              return {
                                value: c.credentialId,
                                label: `${c.name} (${formatProviderLabel(c.provider)}${suffix})`,
                                searchText: `${c.credentialId} ${c.provider}`,
                              };
                            }),
                          ]}
                        />
                      </Field>
                    </div>
                  ) : null}

                  <div className="sm:col-span-2">
                    <Field id="model-api-base-input" label="API address">
                      <input
                        id="model-api-base-input"
                        data-testid="model-api-base-input"
                        type="url"
                        spellCheck={false}
                        placeholder={selectedCredential?.apiBase || 'https://api.example.com/v1'}
                        value={form.apiBase}
                        onChange={(e) => set({ apiBase: e.target.value })}
                        className="ledger-input font-mono-tabular"
                      />
                    </Field>
                  </div>

                  {form.provider === 'azure_openai' ? (
                    <Field id="model-api-version-input" label="Azure API version">
                      <input
                        id="model-api-version-input"
                        data-testid="model-api-version-input"
                        type="text"
                        spellCheck={false}
                        placeholder={DEFAULT_API_VERSION}
                        value={form.apiVersion}
                        onChange={(e) => set({ apiVersion: e.target.value })}
                        className="ledger-input font-mono-tabular"
                      />
                    </Field>
                  ) : null}

                  {form.provider === 'aws_bedrock' ? (
                    <Field id="model-aws-region-input" label="AWS region">
                      <input
                        id="model-aws-region-input"
                        data-testid="model-aws-region-input"
                        type="text"
                        list={`edit-aws-regions-${model.modelId}`}
                        spellCheck={false}
                        placeholder="us-east-1"
                        value={form.awsRegion}
                        onChange={(e) => set({ awsRegion: e.target.value })}
                        className="ledger-input font-mono-tabular"
                      />
                      <datalist id={`edit-aws-regions-${model.modelId}`}>
                        {AWS_BEDROCK_REGIONS.map((r) => (
                          <option key={r} value={r} />
                        ))}
                      </datalist>
                    </Field>
                  ) : null}

                  {!isKeyless && selectedCredential?.storageMode === 'litellm_encrypted_vault' && keysAllowed ? (
                    <div className="sm:col-span-2">
                      <Field id="model-edit-inline-key" label="One-time API key (optional, for legacy vault keys)">
                        <SecretInput
                          id="model-edit-inline-key"
                          testId="model-edit-inline-key"
                          placeholder="Leave blank if saved vault key works automatically"
                          value={form.inlineApiKey}
                          onChange={(inlineApiKey) => set({ inlineApiKey })}
                        />
                      </Field>
                    </div>
                  ) : null}

                  <Field id="model-auth-header-name" label="Custom auth header (optional)">
                    <input
                      id="model-auth-header-name"
                      type="text"
                      spellCheck={false}
                      placeholder="Authorization"
                      value={form.authHeaderName}
                      onChange={(e) => set({ authHeaderName: e.target.value })}
                      className="ledger-input font-mono-tabular"
                    />
                  </Field>
                  <Field id="model-auth-header-prefix" label="Auth header prefix (optional)">
                    <input
                      id="model-auth-header-prefix"
                      type="text"
                      spellCheck={false}
                      placeholder="Bearer"
                      value={form.authHeaderPrefix}
                      onChange={(e) => set({ authHeaderPrefix: e.target.value })}
                      className="ledger-input font-mono-tabular"
                    />
                  </Field>

                  <div className="sm:col-span-2 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="ledger-label mb-0">Extra HTTP headers</span>
                      <button
                        type="button"
                        onClick={() => setExtraHeaders((rows) => [...rows, { key: '', value: '' }])}
                        className="ledger-btn-secondary ledger-btn-sm"
                      >
                        <Plus className="size-3.5" aria-hidden="true" />
                        Add header
                      </button>
                    </div>
                    {extraHeaders.map((row, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <input
                          type="text"
                          aria-label={`Extra header ${idx + 1} name`}
                          spellCheck={false}
                          placeholder="X-Custom-Header"
                          value={row.key}
                          onChange={(e) =>
                            setExtraHeaders((rows) =>
                              rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                            )
                          }
                          className="ledger-input flex-1 font-mono-tabular"
                        />
                        <input
                          type="text"
                          aria-label={`Extra header ${idx + 1} value`}
                          spellCheck={false}
                          placeholder="value"
                          value={row.value}
                          onChange={(e) =>
                            setExtraHeaders((rows) =>
                              rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                            )
                          }
                          className="ledger-input flex-1 font-mono-tabular"
                        />
                        <button
                          type="button"
                          aria-label={`Remove header ${idx + 1}`}
                          onClick={() => setExtraHeaders((rows) => rows.filter((_, i) => i !== idx))}
                          className="grid size-9 shrink-0 place-items-center rounded-lg border border-line text-muted hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad"
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              )}
              </div>
            ) : null}

            {requiresConnectionTest ? (
              <div
                data-testid="model-edit-connection-gate"
                className={cn(
                  'anim-fade space-y-3 rounded-xl border p-3.5 text-small',
                  connectionTestPassed
                    ? 'border-status-healthy-border bg-good-soft/40'
                    : 'border-status-alert-border bg-warn-soft/40',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 font-semibold text-ink">
                      {connectionTestPassed ? (
                        <CheckCircle2 className="size-4 text-good" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="size-4 text-warn" aria-hidden="true" />
                      )}
                      {connectionTestPassed
                        ? 'Connection verified — ready to save'
                        : testExpired
                          ? 'Verification expired — test again before saving'
                          : testStale
                            ? 'Routing edited — test connection again before saving'
                            : 'Connection check required before saving'}
                    </p>
                    <p className="mt-0.5 text-caption text-mid">
                      {connectionTestPassed && expiresAt ? (
                        <span className="inline-flex items-center gap-1 font-mono-tabular text-good">
                          <Clock className="size-3" aria-hidden="true" />
                          Valid for {formatCountdown(remainingSec)}
                        </span>
                      ) : (
                        'Live models require a passing through-gateway check before committing routing changes.'
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="btn-edit-test-connection"
                    disabled={testing}
                    onClick={() => void runConnectionCheck()}
                    className="ledger-btn-secondary"
                  >
                    {testing ? (
                      <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Play className="size-3.5" aria-hidden="true" />
                    )}
                    {testing ? 'Testing…' : 'Test connection'}
                  </button>
                </div>

                {testError ? (
                  <p role="alert" className="rounded-lg bg-bad-soft px-3 py-2 text-bad">
                    {testError}
                  </p>
                ) : null}

                {testResult ? (
                  <ul className="divide-y divide-line rounded-xl border border-line bg-card">
                    {testResult.checks.map((c) => {
                      const detected =
                        form.deploymentBackend === 'vertex_model_garden_maas' &&
                        (c.status === 'fail' || c.status === 'warn')
                          ? detectModelGardenEnablementAction({
                              errorCode: extractCheckErrorCode(c as RichCheck),
                              detail: c.detail,
                              remediation: c.remediation,
                              publisher: form.publisherId,
                              provider: form.provider,
                            })
                          : null;
                      const parsed = detected
                        ? parsePublisherAndSlug({
                            publisher: form.publisherId,
                            provider: form.provider,
                            upstreamModelId: form.upstreamModelId,
                            modelId: model.modelId,
                          })
                        : null;
                      return (
                        <CheckRow
                          key={c.id}
                          check={c}
                          action={
                            detected && parsed ? (
                              <button
                                type="button"
                                data-testid="btn-edit-enable-model-garden"
                                onClick={() =>
                                  setEnableTarget({
                                    publisher: parsed.publisher,
                                    modelSlug: parsed.modelSlug,
                                    displayName: form.displayName.trim() || model.displayName,
                                    provider: form.provider,
                                    location: form.vertexLocation.trim() || 'global',
                                    projectId:
                                      form.vertexProject.trim() ||
                                      readiness?.defaultGcpProjectId ||
                                      capabilities.gcpProjectId ||
                                      null,
                                    partnerServiceName: detected.partnerServiceName,
                                    requiresDataSharingProvider: detected.provider,
                                    requiredActionCode: detected.code,
                                    requiredActionMessage: c.remediation ?? c.detail,
                                  })
                                }
                                className="ledger-btn-primary ledger-btn-sm"
                              >
                                <ShieldCheck className="size-3.5" aria-hidden="true" />
                                {detected.buttonLabel}
                              </button>
                            ) : undefined
                          }
                        />
                      );
                    })}
                  </ul>
                ) : null}

                {needsComplianceAck ? (
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-status-alert-border bg-card p-2.5 text-caption text-ink">
                    <input
                      type="checkbox"
                      checked={form.complianceAcknowledged}
                      onChange={(e) => set({ complianceAcknowledged: e.target.checked })}
                      className="mt-0.5 size-4 shrink-0 accent-plot"
                    />
                    <span>
                      <ShieldAlert className="mr-1 inline size-3.5 text-warn" aria-hidden="true" />
                      I understand requests to this model will now leave Google Cloud.
                    </span>
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>
        </DrawerSection>

        {lifecycle === 'pilot' ? (
          <DrawerSection icon={Users} title="Pilot teams">
            {teams.length === 0 ? (
              <p className="text-small text-warn">No teams exist yet. Pilot models require at least one team.</p>
            ) : (
              <div className="grid max-h-40 grid-cols-1 gap-1.5 overflow-y-auto sm:grid-cols-2">
                {teams.map((t) => {
                  const checked = form.pilotTeamIds.includes(t.teamId);
                  return (
                    <label
                      key={t.teamId}
                      className={cn(
                        'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-small',
                        checked ? 'border-plot bg-accent-subtle/50' : 'border-line bg-card',
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          set({
                            pilotTeamIds: checked
                              ? form.pilotTeamIds.filter((id) => id !== t.teamId)
                              : [...form.pilotTeamIds, t.teamId],
                          })
                        }
                        className="size-4 accent-plot"
                      />
                      <span className="truncate text-ink">{t.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
            {pilotMissingTeams ? (
              <p className="mt-2 text-caption font-medium text-bad">
                Select at least one team so this pilot model remains accessible to its pilot group.
              </p>
            ) : null}
          </DrawerSection>
        ) : null}

        <DrawerSection
          icon={CircleDollarSign}
          title="Pricing per 1M tokens (USD)"
          info="These rates calculate request costs in this console. The bar illustrates a sample request with 100,000 input tokens (50% cached) and 4,000 output tokens."
        >
          <div className="grid grid-cols-2 gap-4">
            {price('model-input-usd', 'Input', 'input')}
            {price('model-output-usd', 'Output', 'output')}
            {price('model-cached-usd', 'Cached input', 'cached')}
            {price('model-thinking-usd', 'Reasoning', 'thinking')}
            <Field id="model-lc-threshold" label="Long-context threshold (tokens)">
              <input
                id="model-lc-threshold"
                type="number"
                step="10000"
                min="0"
                value={form.longFrom}
                onChange={(e) => set({ longFrom: e.target.value })}
                className="ledger-input font-mono-tabular"
              />
            </Field>
            <Field id="model-lc-mult" label="Long-context price multiplier">
              <input
                id="model-lc-mult"
                type="number"
                step="0.1"
                min="1"
                value={form.longTimes}
                onChange={(e) => set({ longTimes: e.target.value })}
                className="ledger-input font-mono-tabular"
              />
            </Field>
            <Field id="model-cache-write-usd" label="Cache write (optional)">
              <input
                id="model-cache-write-usd"
                data-testid="model-cache-write-usd"
                type="number"
                step="0.001"
                min="0"
                max="10000"
                placeholder="None"
                value={form.cacheWriteUsd}
                onChange={(e) => set({ cacheWriteUsd: e.target.value })}
                className="ledger-input font-mono-tabular"
              />
            </Field>
            <Field id="model-cache-write-effective-at" label="Cache write start date (optional)">
              <input
                id="model-cache-write-effective-at"
                data-testid="model-cache-write-effective-at"
                type="date"
                value={form.cacheWriteEffectiveAt}
                onChange={(e) => set({ cacheWriteEffectiveAt: e.target.value })}
                className="ledger-input font-mono-tabular"
              />
            </Field>
          </div>
          {cacheWriteSummary ? (
            <p data-testid="model-cache-write-summary" className="mt-3 text-caption text-mid">
              {cacheWriteSummary}
            </p>
          ) : null}
          <div className="mt-4 rounded-xl bg-paper p-3.5">
            <p className="mb-2 flex items-baseline justify-between gap-2 text-small text-mid">
              Sample request estimate
              <b className="font-mono-tabular text-body font-semibold text-ink">{cents(sample.costUsd)}</b>
            </p>
            <SplitBar parts={parts} label="Sample request" />
            <Legend className="mt-2.5" items={parts} />
          </div>
        </DrawerSection>

        <DrawerSection
          icon={ArrowRightLeft}
          title="Budget downgrade"
          info="When a user reaches the downgrade threshold, requests route to the global economy target unless customized or disabled here."
        >
          <Field id="model-downgrade-target" label="Downgrade target">
            <SearchableSelect
              id="model-downgrade-target"
              testId="model-downgrade-target"
              ariaLabel="Downgrade target"
              value={form.cheaper}
              onChange={(cheaper) => set({ cheaper })}
              searchPlaceholder="Search models..."
              options={[
                {
                  value: '',
                  label: globalDowngradeName
                    ? `Follow global default (${globalDowngradeName})`
                    : 'Follow global default',
                },
                { value: NO_DOWNGRADE_SENTINEL, label: 'Never downgrade' },
                ...(currentCheaperEntry
                  ? [
                      {
                        value: currentCheaperEntry.modelId,
                        label: `${currentCheaperEntry.displayName} (${formatTierLabel(currentCheaperEntry.tier)}, currently unavailable)`,
                        searchText: currentCheaperEntry.modelId,
                      },
                    ]
                  : []),
                ...routableOthers.map((m) => ({
                  value: m.modelId,
                  label: `${m.displayName} (${formatTierLabel(m.tier)})`,
                  searchText: `${m.modelId} ${m.provider}`,
                })),
              ]}
            />
          </Field>
          <p className="mt-2 text-caption text-muted">
            <SafeRoutingDefaultsLink>
              Manage global defaults in Routing &amp; fallbacks →
            </SafeRoutingDefaultsLink>
          </p>
        </DrawerSection>

        <FallbackEditor
          model={model}
          models={models}
          value={fallbacks}
          onChange={setFallbacks}
          globalFallbackNames={globalFallbackNames}
        />

        {lifecycle !== 'draft' ? (
          <DrawerSection icon={Power} title="Availability">
            <div className="space-y-3">
              <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
                <input
                  id="model-enabled-checkbox"
                  type="checkbox"
                  checked={form.enabled}
                  onChange={(e) => set({ enabled: e.target.checked })}
                  className="size-4 accent-plot"
                />
                Available to users
              </label>
              <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
                <input
                  id="model-deprecated-checkbox"
                  data-testid="model-deprecated-checkbox"
                  type="checkbox"
                  checked={form.deprecated}
                  onChange={(e) => set({ deprecated: e.target.checked })}
                  className="size-4 accent-plot"
                />
                Mark as deprecated
              </label>
              {form.deprecated ? (
                <div className={cn('anim-fade space-y-3 sm:pl-6')}>
                  <Field id="model-deprecation-notice" label="Note">
                    <input
                      id="model-deprecation-notice"
                      data-testid="model-deprecation-notice"
                      type="text"
                      maxLength={300}
                      placeholder="Retires March 1 — use Gemini 4 Neon"
                      value={form.notice}
                      onChange={(e) => set({ notice: e.target.value })}
                      className="ledger-input"
                    />
                  </Field>
                  <Field id="model-replacement-select" label="Recommended replacement">
                    <SearchableSelect
                      id="model-replacement-select"
                      ariaLabel="Recommended replacement"
                      value={form.replacement}
                      onChange={(replacement) => set({ replacement })}
                      searchPlaceholder="Search models..."
                      options={[
                        { value: '', label: 'None' },
                        ...(currentReplacementEntry
                          ? [
                              {
                                value: currentReplacementEntry.modelId,
                                label: `${currentReplacementEntry.displayName} (currently unavailable)`,
                                searchText: currentReplacementEntry.modelId,
                              },
                            ]
                          : []),
                        ...routableOthers.map((m) => ({
                          value: m.modelId,
                          label: m.displayName,
                          searchText: `${m.modelId} ${m.provider}`,
                        })),
                      ]}
                    />
                  </Field>
                </div>
              ) : null}
            </div>
          </DrawerSection>
        ) : null}

        <button type="button" onClick={onDelete} className="ledger-btn-danger">
          Delete model
        </button>
      </form>

      {downgradeConflict ? (
        <Dialog
          title={`${model.displayName} is configured as a downgrade target`}
          icon={TriangleAlert}
          tone="warn"
          onClose={() => setDowngradeConflict(null)}
          testId="model-edit-downgrade-conflict-dialog"
          footer={
            <>
              <button
                type="button"
                onClick={() => setDowngradeConflict(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-force-save-model-edit"
                onClick={() => void commitSave(true)}
                className="ledger-btn-danger"
              >
                Save anyway
              </button>
            </>
          }
        >
          <p className="text-body text-mid">{downgradeConflict}</p>
        </Dialog>
      ) : null}
      <EnableModelGardenDialog
        open={enableTarget !== null}
        target={enableTarget}
        onClose={() => setEnableTarget(null)}
        afterEnabledActionLabel="Re-test now"
        onAfterEnabledAction={async () => {
          setEnableTarget(null);
          await runConnectionCheck();
        }}
      />
    </>
  );
}
