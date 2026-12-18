import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ModelBillingReconciliation,
  ModelCandidateTestCheck,
  ModelCandidateTestResponse,
  ModelCatalogEntry,
  ModelDeploymentBackend,
  ModelEgressBoundary,
  ModelGardenDedicatedEndpoint,
  ModelGardenPreset,
  ModelLifecycleStatus,
  ModelOnboardingReadinessCheck,
  ModelOnboardingReadinessResponse,
  ModelProvider,
  ModelTier,
  ModelWireProtocol,
  ProviderCredential,
  ProviderCredentialStorageMode,
  ProviderCredentialTestResponse,
} from '@agy/shared';
import {
  GCP_PROJECT_ID_REGEX,
  SAFE_SECRET_MANAGER_REF_REGEX,
  computeCostBreakdown,
  containsEnvInterpolation,
  isSafeHttpsIssuerUrl,
} from '@agy/shared';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Cloud,
  Cpu,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import {
  createModel,
  createProviderCredential,
  discoverModelGarden,
  getHierarchy,
  getModelOnboardingReadiness,
  getProviderCredentials,
  testCandidateModel,
  testProviderCredential,
} from '../../api/client';
import { StatusTag } from '../StatusTag';
import { SignalStrengthBars } from '../preline/PrelinePrimitives';
import { useToast } from '../ToastProvider';
import {
  formatCurrency,
  formatLatency,
  formatModelRate,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
  pluralize,
} from '../../utils/format';

export interface ModelWizardTeamOption {
  teamId: string;
  name: string;
  buId?: string;
  buName?: string;
  active?: boolean;
}

export interface ModelOnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  /** Existing catalog models used for 90% downgrade target options & duplicate modelId checks. */
  existingModels?: ModelCatalogEntry[];
  /** Optional list of teams for Step 5 Pilot selection; auto-loaded from hierarchy if omitted. */
  teams?: ModelWizardTeamOption[];
  /** Called after a model is successfully created/published so the parent refreshes its catalog. */
  onCreated: (model: ModelCatalogEntry) => void | Promise<void>;
}

type WizardStep = 1 | 2 | 3 | 4 | 5;
type SourceChoice =
  | 'vertex_model_garden_maas'
  | 'vertex_dedicated_endpoint'
  | 'external_provider_key';

type PresetFamilyKey = 'all' | 'gemini' | 'claude' | 'gpt' | 'llama' | 'deepseek' | 'mistral';

const WIZARD_STEPS: Array<{ step: WizardStep; label: string }> = [
  { step: 1, label: '1. Source' },
  { step: 2, label: '2. Endpoint & Key' },
  { step: 3, label: '3. Pricing & Guardrails' },
  { step: 4, label: '4. Pre-Flight Check' },
  { step: 5, label: '5. Rollout & Publish' },
];

const MODEL_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

const VERTEX_MAAS_REGIONS = ['global', 'asia-southeast1', 'us-central1', 'europe-west4', 'us-east5'];
const VERTEX_DEDICATED_REGIONS = [
  'us-central1',
  'asia-southeast1',
  'europe-west4',
  'us-east5',
  'global',
];

const VERTEX_MAAS_PROVIDERS: ModelProvider[] = [
  'google',
  'anthropic',
  'openai',
  'xai',
  'meta',
  'deepseek',
  'mistral',
];

const EXTERNAL_PROVIDERS: ModelProvider[] = [
  'anthropic',
  'openai',
  'xai',
  'azure_openai',
  'deepseek',
  'mistral',
  'meta',
  'custom_openai',
];

const PRESET_FAMILIES: Array<{ key: PresetFamilyKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'gemini', label: 'Gemini 4' },
  { key: 'claude', label: 'Claude 5.x on Vertex' },
  { key: 'gpt', label: 'GPT-6.x on Vertex' },
  { key: 'llama', label: 'Llama 4' },
  { key: 'deepseek', label: 'DeepSeek R1' },
  { key: 'mistral', label: 'Mistral' },
];

const EXTERNAL_UPSTREAM_PLACEHOLDERS: Record<ModelProvider, string> = {
  anthropic: 'claude-sonnet-4-5-20250929',
  openai: 'gpt-4.1',
  xai: 'grok-3',
  azure_openai: 'my-gpt4o-deployment',
  deepseek: 'deepseek-reasoner',
  mistral: 'mistral-large-latest',
  meta: 'Llama-4-Maverick-17B-128E-Instruct-FP8',
  custom_openai: 'org/custom-model-v1',
  google: 'gemini-2.5-pro',
};

const READINESS_SHORT_LABELS: Record<string, string> = {
  gateway_router: 'Gateway Router',
  redis_policy_sync: 'Redis Sync',
  vertex_ai_adc: 'Vertex ADC',
  model_armor_guardrail: 'Model Armor',
  credential_vault: 'Credential Vault',
};

function defaultWireProtocolFor(
  source: SourceChoice,
  provider: ModelProvider,
): ModelWireProtocol {
  if (source === 'vertex_model_garden_maas') {
    if (provider === 'google') return 'genai';
    if (provider === 'anthropic') return 'anthropic';
    return 'openai';
  }
  if (source === 'vertex_dedicated_endpoint') {
    return provider === 'google' ? 'genai' : 'openai';
  }
  if (provider === 'anthropic') return 'anthropic';
  if (provider === 'google') return 'genai';
  return 'openai';
}

function defaultPricingForTier(tier: ModelTier): {
  input: string;
  output: string;
  cached: string;
  thinking: string;
} {
  switch (tier) {
    case 'flash_lite':
      return { input: '0.15', output: '0.60', cached: '0.02', thinking: '0.60' };
    case 'flash':
      return { input: '1.00', output: '4.00', cached: '0.10', thinking: '4.00' };
    case 'pro':
      return { input: '2.00', output: '10.00', cached: '0.15', thinking: '10.00' };
    case 'frontier':
      return { input: '4.00', output: '20.00', cached: '0.25', thinking: '20.00' };
  }
}

function matchesPresetFamily(preset: ModelGardenPreset, family: PresetFamilyKey): boolean {
  if (family === 'all') return true;
  const hay = `${preset.modelId} ${preset.displayName} ${preset.provider} ${preset.upstreamModelId}`.toLowerCase();
  switch (family) {
    case 'gemini':
      return preset.provider === 'google' || hay.includes('gemini');
    case 'claude':
      return preset.provider === 'anthropic' || hay.includes('claude');
    case 'gpt':
      return preset.provider === 'openai' || hay.includes('gpt');
    case 'llama':
      return preset.provider === 'meta' || hay.includes('llama');
    case 'deepseek':
      return preset.provider === 'deepseek' || hay.includes('deepseek');
    case 'mistral':
      return preset.provider === 'mistral' || hay.includes('mistral');
  }
}

function slugifyModelAlias(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) return '';
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `m-${cleaned}`;
}

function suggestUniqueAlias(baseId: string, existing: ModelCatalogEntry[]): string {
  const normalizedBase = baseId.trim();
  if (!normalizedBase) return '';
  const existingSet = new Set(existing.map((m) => m.modelId.toLowerCase()));
  const firstCandidate = `${normalizedBase}-pilot`.slice(0, 64);
  if (!existingSet.has(firstCandidate.toLowerCase())) return firstCandidate;
  let suffix = 2;
  while (
    existingSet.has(`${normalizedBase}-pilot-${suffix}`.slice(0, 64).toLowerCase()) &&
    suffix < 100
  ) {
    suffix += 1;
  }
  return `${normalizedBase}-pilot-${suffix}`.slice(0, 64);
}

function formatCountdownSeconds(remainingSec: number): string {
  const safe = Math.max(0, Math.floor(remainingSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function readinessChipTone(status: ModelOnboardingReadinessCheck['status']): string {
  switch (status) {
    case 'pass':
      return 'border-status-healthy-border bg-positive-soft/50 text-positive';
    case 'warn':
      return 'border-status-alert-border bg-status-alert-bg/55 text-status-alert';
    case 'fail':
      return 'border-status-blocked-border bg-status-blocked-bg/55 text-status-blocked';
  }
}

function renderReadinessDot(status: ModelOnboardingReadinessCheck['status']) {
  switch (status) {
    case 'pass':
      return <CheckCircle2 className="h-3 w-3 shrink-0" strokeWidth={2} />;
    case 'warn':
      return <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={2} />;
    case 'fail':
      return <XCircle className="h-3 w-3 shrink-0" strokeWidth={2} />;
  }
}

function renderCheckStatusIcon(status: ModelCandidateTestCheck['status']) {
  switch (status) {
    case 'pass':
      return <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />;
    case 'warn':
      return (
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" strokeWidth={1.75} />
      );
    case 'fail':
      return <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked" strokeWidth={1.75} />;
    case 'skipped':
      return <MinusCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />;
  }
}

export function ModelOnboardingWizard({
  open,
  onClose,
  existingModels = [],
  teams: teamsProp,
  onCreated,
}: ModelOnboardingWizardProps) {
  const { pushToast } = useToast();
  const wasOpenRef = useRef(false);
  const autoTestedFingerprintRef = useRef<string | null>(null);

  const [step, setStep] = useState<WizardStep>(1);
  const [stepError, setStepError] = useState<string | null>(null);

  // Readiness strip state
  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [loadingReadiness, setLoadingReadiness] = useState(false);

  // Model Garden live discovery state
  const [presets, setPresets] = useState<ModelGardenPreset[]>([]);
  const [dedicatedEndpoints, setDedicatedEndpoints] = useState<ModelGardenDedicatedEndpoint[]>([]);
  const [discoveringGarden, setDiscoveringGarden] = useState(false);
  const [discoveryStatus, setDiscoveryStatus] = useState<'live' | 'presets_only' | null>(null);
  const [discoveryMessage, setDiscoveryMessage] = useState<string | null>(null);
  const [presetSearch, setPresetSearch] = useState('');
  const [presetFamily, setPresetFamily] = useState<PresetFamilyKey>('all');
  const [inCatalogPresetSource, setInCatalogPresetSource] = useState<string | null>(null);

  // External provider credentials & teams state
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState(false);
  const [loadingCredentials, setLoadingCredentials] = useState(false);
  const [loadedTeams, setLoadedTeams] = useState<ModelWizardTeamOption[]>(teamsProp ?? []);
  const [teamSearch, setTeamSearch] = useState('');

  // Step 1: Source & Boundary
  const [sourceChoice, setSourceChoice] = useState<SourceChoice>('vertex_model_garden_maas');

  // Step 2: Endpoint & Credential Configuration
  const [provider, setProvider] = useState<ModelProvider>('google');
  const [tier, setTier] = useState<ModelTier>('pro');
  const [modelId, setModelId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [upstreamModelId, setUpstreamModelId] = useState('');
  const [vertexProject, setVertexProject] = useState('');
  const [vertexLocation, setVertexLocation] = useState('global');
  const [vertexEndpointId, setVertexEndpointId] = useState('');
  const [apiBase, setApiBase] = useState('');
  const [wireProtocol, setWireProtocol] = useState<ModelWireProtocol>('genai');
  const [credentialId, setCredentialId] = useState('');
  // Write-only in-memory key for Encrypted Vault remote probe/binding (never persisted)
  const [ephemeralVaultKey, setEphemeralVaultKey] = useState('');
  const [showEphemeralVaultKey, setShowEphemeralVaultKey] = useState(false);

  // Step 2 Inline Add Credential Form
  const [inlineCredOpen, setInlineCredOpen] = useState(false);
  const [inlineCredStorageMode, setInlineCredStorageMode] =
    useState<ProviderCredentialStorageMode>('gcp_secret_manager');
  const [inlineCredName, setInlineCredName] = useState('');
  const [inlineCredSecretRef, setInlineCredSecretRef] = useState('');
  const [inlineCredApiKey, setInlineCredApiKey] = useState('');
  const [showInlineCredApiKey, setShowInlineCredApiKey] = useState(false);
  const [inlineCredApiBase, setInlineCredApiBase] = useState('');
  const [inlineCredApiVersion, setInlineCredApiVersion] = useState('2024-10-21');
  const [inlineCredTesting, setInlineCredTesting] = useState(false);
  const [inlineCredTestRes, setInlineCredTestRes] =
    useState<ProviderCredentialTestResponse | null>(null);
  const [inlineCredSaving, setInlineCredSaving] = useState(false);
  const [inlineCredError, setInlineCredError] = useState<string | null>(null);

  // Step 3: Pricing & Guardrails
  const [inputUsd, setInputUsd] = useState('2.00');
  const [outputUsd, setOutputUsd] = useState('10.00');
  const [cachedUsd, setCachedUsd] = useState('0.15');
  const [thinkingUsd, setThinkingUsd] = useState('10.00');
  const [longThreshold, setLongThreshold] = useState('1000000');
  const [longMultiplier, setLongMultiplier] = useState('1.0');
  const [downgradeTarget, setDowngradeTarget] = useState('gemini-4-hydrogen');

  // Step 4: Pre-Flight Verification Gate
  const [probePrompt, setProbePrompt] = useState(
    'Reply with OK and confirm your model name in one brief sentence.',
  );
  const [showProbeOptions, setShowProbeOptions] = useState(false);
  const [testingCandidate, setTestingCandidate] = useState(false);
  const [testResult, setTestResult] = useState<ModelCandidateTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testedFingerprint, setTestedFingerprint] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [draftBypassSelected, setDraftBypassSelected] = useState(false);

  // Step 5: Rollout, Compliance & Publish
  const [lifecycleStatus, setLifecycleStatus] = useState<ModelLifecycleStatus>('pilot');
  const [selectedPilotTeamIds, setSelectedPilotTeamIds] = useState<string[]>([]);
  const [complianceAcknowledged, setComplianceAcknowledged] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  // Sync teams prop when supplied by parent
  useEffect(() => {
    if (teamsProp !== undefined) {
      setLoadedTeams(teamsProp);
    }
  }, [teamsProp]);

  const deploymentBackend: ModelDeploymentBackend = useMemo(() => {
    if (sourceChoice === 'vertex_model_garden_maas') return 'vertex_model_garden_maas';
    if (sourceChoice === 'vertex_dedicated_endpoint') return 'vertex_dedicated_endpoint';
    return provider === 'custom_openai' ? 'openai_compatible_custom' : 'external_provider_key';
  }, [sourceChoice, provider]);

  const egressBoundary: ModelEgressBoundary =
    sourceChoice === 'external_provider_key' ? 'external_egress' : 'in_perimeter_gcp';

  const billingReconciliation: ModelBillingReconciliation =
    sourceChoice === 'external_provider_key' ? 'gateway_estimated_only' : 'gcp_billing_export';

  const selectedCredential = useMemo(
    () => credentials.find((c) => c.credentialId === credentialId) ?? null,
    [credentials, credentialId],
  );

  const loadReadiness = useCallback(async () => {
    setLoadingReadiness(true);
    try {
      const res = await getModelOnboardingReadiness();
      setReadiness(res);
      setAllowManagedVaultApiKeys(res.allowManagedVaultApiKeys);
      setVertexProject((prev) => prev || res.defaultGcpProjectId || '');
    } catch {
      // Keep UI functional even if readiness probe transiently fails
    } finally {
      setLoadingReadiness(false);
    }
  }, []);

  const loadVaultCredentials = useCallback(async () => {
    setLoadingCredentials(true);
    try {
      const res = await getProviderCredentials();
      setCredentials(res.credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'));
      setAllowManagedVaultApiKeys(res.allowManagedVaultApiKeys);
    } catch {
      // Non-blocking on initial open
    } finally {
      setLoadingCredentials(false);
    }
  }, []);

  const runDiscoverGarden = useCallback(
    async (overrideProject?: string, overrideLocation?: string, notify = false) => {
      setDiscoveringGarden(true);
      try {
        const res = await discoverModelGarden({
          projectId: (overrideProject ?? vertexProject).trim() || undefined,
          location: (overrideLocation ?? vertexLocation).trim() || undefined,
        });
        setPresets(res.presets);
        setDedicatedEndpoints(res.dedicatedEndpoints);
        setDiscoveryStatus(res.liveDiscoveryStatus);
        setDiscoveryMessage(res.liveDiscoveryMessage);
        if (res.projectId) {
          setVertexProject((prev) => prev || res.projectId || '');
        }
        if (notify) {
          pushToast({
            variant: res.liveDiscoveryStatus === 'live' ? 'success' : 'info',
            title:
              res.liveDiscoveryStatus === 'live'
                ? 'Live Model Garden discovery completed'
                : 'Loaded curated Model Garden presets',
            description:
              res.liveDiscoveryMessage ??
              `${pluralize(res.presets.length, 'model preset')} and ${pluralize(res.dedicatedEndpoints.length, 'dedicated endpoint')} available.`,
          });
        }
      } catch (err) {
        if (notify) {
          pushToast({
            variant: 'error',
            title: 'Model Garden discovery failed',
            description: err instanceof Error ? err.message : 'Unable to discover Model Garden',
          });
        }
      } finally {
        setDiscoveringGarden(false);
      }
    },
    [vertexProject, vertexLocation, pushToast],
  );

  // Hydrate fresh wizard state on closed -> open transition
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        // Always scrub write-only secrets from React state when closing
        setEphemeralVaultKey('');
        setShowEphemeralVaultKey(false);
        setInlineCredApiKey('');
        setShowInlineCredApiKey(false);
      }
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;

    const defaultFallback =
      existingModels.find((m) => m.modelId === 'gemini-4-hydrogen' && m.enabled)?.modelId ??
      existingModels.find((m) => m.enabled && (m.tier === 'flash' || m.tier === 'flash_lite'))
        ?.modelId ??
      '';

    setStep(1);
    setStepError(null);
    setSourceChoice('vertex_model_garden_maas');
    setProvider('google');
    setTier('pro');
    setModelId('');
    setDisplayName('');
    setUpstreamModelId('');
    setVertexProject('');
    setVertexLocation('global');
    setVertexEndpointId('');
    setApiBase('');
    setWireProtocol('genai');
    setCredentialId('');
    setEphemeralVaultKey('');
    setShowEphemeralVaultKey(false);
    setInlineCredOpen(false);
    setInlineCredStorageMode('gcp_secret_manager');
    setInlineCredName('');
    setInlineCredSecretRef('');
    setInlineCredApiKey('');
    setInlineCredApiBase('');
    setInlineCredApiVersion('2024-10-21');
    setInlineCredTestRes(null);
    setInlineCredError(null);

    setInputUsd('2.00');
    setOutputUsd('10.00');
    setCachedUsd('0.15');
    setThinkingUsd('10.00');
    setLongThreshold('1000000');
    setLongMultiplier('1.0');
    setDowngradeTarget(defaultFallback);

    setPresetSearch('');
    setPresetFamily('all');
    setInCatalogPresetSource(null);
    setShowProbeOptions(false);
    setProbePrompt('Reply with OK and confirm your model name in one brief sentence.');
    setTestResult(null);
    setTestError(null);
    setTestedFingerprint(null);
    setDraftBypassSelected(false);
    autoTestedFingerprintRef.current = null;

    setLifecycleStatus('pilot');
    setSelectedPilotTeamIds([]);
    setTeamSearch('');
    setComplianceAcknowledged(false);
    setPublishError(null);

    void loadReadiness();
    void loadVaultCredentials();
    void runDiscoverGarden('', 'global', false);

    if (teamsProp === undefined) {
      void getHierarchy({ includeUsers: false })
        .then((tree) => {
          const flat: ModelWizardTeamOption[] = [];
          for (const org of tree.organizations) {
            for (const bu of org.businessUnits) {
              for (const t of bu.teams) {
                flat.push({
                  teamId: t.teamId,
                  name: t.name,
                  buId: bu.buId,
                  buName: bu.name,
                  active: t.active,
                });
              }
            }
          }
          setLoadedTeams(flat);
          if (flat.length > 0) {
            setSelectedPilotTeamIds([flat[0].teamId]);
          }
        })
        .catch(() => {
          // Non-blocking team lookup
        });
    } else if (teamsProp.length > 0) {
      setSelectedPilotTeamIds([teamsProp[0].teamId]);
    }
  }, [open, existingModels, teamsProp, loadReadiness, loadVaultCredentials, runDiscoverGarden]);

  // Escape closes modal unless actively publishing
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !publishing) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, publishing, onClose]);

  // Live 1-second verification token expiry countdown ticker
  useEffect(() => {
    if (!open || !testResult?.verificationExpiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(id);
  }, [open, testResult?.verificationExpiresAt]);

  // Deterministic input fingerprint across ALL Steps 1-3 fields so ANY edit invalidates verificationToken
  const candidateFingerprint = useMemo(
    () =>
      JSON.stringify({
        sourceChoice,
        deploymentBackend,
        provider,
        tier,
        modelId: modelId.trim().toLowerCase(),
        displayName: displayName.trim(),
        upstreamModelId: upstreamModelId.trim(),
        vertexProject: vertexProject.trim().toLowerCase(),
        vertexLocation: vertexLocation.trim().toLowerCase(),
        vertexEndpointId: vertexEndpointId.trim(),
        apiBase: apiBase.trim().replace(/\/+$/, ''),
        wireProtocol,
        credentialId: credentialId.trim(),
        ephemeralKeyLen: ephemeralVaultKey.trim().length,
        ephemeralKeyEdge:
          ephemeralVaultKey.trim().length >= 4
            ? `${ephemeralVaultKey.trim().slice(0, 2)}:${ephemeralVaultKey.trim().slice(-2)}`
            : '',
        inputUsd: inputUsd.trim(),
        outputUsd: outputUsd.trim(),
        cachedUsd: cachedUsd.trim(),
        thinkingUsd: thinkingUsd.trim(),
        longThreshold: longThreshold.trim(),
        longMultiplier: longMultiplier.trim(),
        downgradeTarget: downgradeTarget.trim(),
      }),
    [
      sourceChoice,
      deploymentBackend,
      provider,
      tier,
      modelId,
      displayName,
      upstreamModelId,
      vertexProject,
      vertexLocation,
      vertexEndpointId,
      apiBase,
      wireProtocol,
      credentialId,
      ephemeralVaultKey,
      inputUsd,
      outputUsd,
      cachedUsd,
      thinkingUsd,
      longThreshold,
      longMultiplier,
      downgradeTarget,
    ],
  );

  const isTestStale = Boolean(testedFingerprint && testedFingerprint !== candidateFingerprint);

  const verificationExpiresMs = testResult?.verificationExpiresAt
    ? Date.parse(testResult.verificationExpiresAt)
    : Number.NaN;
  const verificationRemainingSec = Number.isFinite(verificationExpiresMs)
    ? Math.max(0, Math.floor((verificationExpiresMs - nowMs) / 1000))
    : 0;
  const isVerificationExpired = Boolean(
    testResult?.verificationExpiresAt &&
      Number.isFinite(verificationExpiresMs) &&
      verificationExpiresMs <= nowMs,
  );

  // Strict completed pre-flight gate condition
  const preFlightCompleted = Boolean(
    testResult &&
      !isTestStale &&
      !isVerificationExpired &&
      testResult.preFlightStatus === 'completed' &&
      Boolean(testResult.verificationToken),
  );

  const effectiveVerificationToken = preFlightCompleted ? (testResult?.verificationToken ?? null) : null;

  // Whenever inputs change after a verified run, clear stale draft bypass and reset if needed
  useEffect(() => {
    if (isTestStale) {
      setDraftBypassSelected(false);
    }
  }, [isTestStale]);

  const runCandidatePreFlight = useCallback(async () => {
    const fpAtStart = candidateFingerprint;
    autoTestedFingerprintRef.current = fpAtStart;
    setTestingCandidate(true);
    setTestError(null);
    setDraftBypassSelected(false);

    const parsedInputUsd = Number(inputUsd);
    const parsedOutputUsd = Number(outputUsd);
    const parsedCachedUsd = Number(cachedUsd);
    const parsedThinkingUsd = Number(thinkingUsd);
    const parsedThreshold = Math.round(Number(longThreshold) || 1_000_000);
    const parsedMultiplier = Math.max(1, Number(longMultiplier) || 1);

    try {
      const payload: Record<string, unknown> = {
        modelId: modelId.trim(),
        displayName: displayName.trim() || modelId.trim(),
        provider,
        tier,
        deploymentBackend,
        wireProtocol,
        inputUsdPer1m: Number.isFinite(parsedInputUsd) ? parsedInputUsd : 2,
        outputUsdPer1m: Number.isFinite(parsedOutputUsd) ? parsedOutputUsd : 10,
        cachedInputUsdPer1m: Number.isFinite(parsedCachedUsd) ? parsedCachedUsd : 0,
        thinkingOutputUsdPer1m: Number.isFinite(parsedThinkingUsd) ? parsedThinkingUsd : 10,
        longContextThreshold: parsedThreshold,
        longContextMultiplier: parsedMultiplier,
        probePrompt:
          probePrompt.trim() || 'Reply with OK and confirm your model name in one brief sentence.',
      };

      if (sourceChoice === 'vertex_model_garden_maas') {
        payload.upstreamModelId = upstreamModelId.trim() || null;
        payload.vertexProject = vertexProject.trim() || null;
        payload.vertexLocation = vertexLocation.trim() || 'global';
      } else if (sourceChoice === 'vertex_dedicated_endpoint') {
        payload.vertexEndpointId = vertexEndpointId.trim() || null;
        payload.upstreamModelId = upstreamModelId.trim() || null;
        payload.vertexProject = vertexProject.trim() || null;
        payload.vertexLocation = vertexLocation.trim() || 'us-central1';
      } else {
        payload.upstreamModelId = upstreamModelId.trim() || null;
        payload.apiBase = apiBase.trim() || null;
        payload.credentialId = credentialId.trim() || null;
        if (allowManagedVaultApiKeys && ephemeralVaultKey.trim()) {
          payload.inlineApiKey = ephemeralVaultKey.trim();
        }
      }

      const res = await testCandidateModel(payload);
      setTestResult(res);
      setTestedFingerprint(fpAtStart);
      setNowMs(Date.now());
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Pre-flight candidate test failed';
      setTestError(msg);
      setTestResult(null);
      setTestedFingerprint(null);
    } finally {
      setTestingCandidate(false);
    }
  }, [
    candidateFingerprint,
    inputUsd,
    outputUsd,
    cachedUsd,
    thinkingUsd,
    longThreshold,
    longMultiplier,
    modelId,
    displayName,
    provider,
    tier,
    deploymentBackend,
    wireProtocol,
    probePrompt,
    sourceChoice,
    upstreamModelId,
    vertexProject,
    vertexLocation,
    vertexEndpointId,
    apiBase,
    credentialId,
    allowManagedVaultApiKeys,
    ephemeralVaultKey,
  ]);

  // Auto-run Pre-Flight Check when entering Step 4 if no fresh result exists for current inputs
  useEffect(() => {
    if (!open || step !== 4 || testingCandidate) return;
    if ((!testResult || isTestStale) && autoTestedFingerprintRef.current !== candidateFingerprint) {
      void runCandidatePreFlight();
    }
  }, [
    open,
    step,
    testingCandidate,
    testResult,
    isTestStale,
    candidateFingerprint,
    runCandidatePreFlight,
  ]);

  // Filtered Model Garden presets
  const filteredPresets = useMemo(() => {
    const q = presetSearch.trim().toLowerCase();
    return presets.filter((p) => {
      if (!matchesPresetFamily(p, presetFamily)) return false;
      if (!q) return true;
      return (
        p.displayName.toLowerCase().includes(q) ||
        p.modelId.toLowerCase().includes(q) ||
        p.upstreamModelId.toLowerCase().includes(q) ||
        formatProviderLabel(p.provider).toLowerCase().includes(q)
      );
    });
  }, [presets, presetFamily, presetSearch]);

  // External credentials grouped: matching selected provider first, then others
  const sortedExternalCredentials = useMemo(() => {
    return [...credentials].sort((a, b) => {
      const aMatch = a.provider === provider ? 0 : 1;
      const bMatch = b.provider === provider ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return a.name.localeCompare(b.name);
    });
  }, [credentials, provider]);

  // Downgrade candidates from existing catalog
  const downgradeCandidates = useMemo(() => {
    return [...existingModels]
      .filter((m) => m.modelId !== modelId.trim())
      .sort((a, b) => {
        const aFlash = a.enabled && (a.tier === 'flash' || a.tier === 'flash_lite') ? 0 : 1;
        const bFlash = b.enabled && (b.tier === 'flash' || b.tier === 'flash_lite') ? 0 : 1;
        if (aFlash !== bFlash) return aFlash - bFlash;
        return a.displayName.localeCompare(b.displayName);
      });
  }, [existingModels, modelId]);

  // Live Sample Cost Estimator (100K input 50% cached + 4K output)
  const sampleCost = useMemo(() => {
    return computeCostBreakdown({
      modelId: modelId.trim() || 'candidate',
      inputTokens: 100_000,
      cachedTokens: 50_000,
      outputTokens: 4_000,
      thinkingTokens: 0,
      pricingEntry: {
        inputUsdPer1m: Math.max(0, Number(inputUsd) || 0),
        outputUsdPer1m: Math.max(0, Number(outputUsd) || 0),
        cachedInputUsdPer1m: Math.max(0, Number(cachedUsd) || 0),
        thinkingOutputUsdPer1m: Math.max(0, Number(thinkingUsd) || 0),
        longContextThreshold: Math.max(0, Math.round(Number(longThreshold) || 1_000_000)),
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
      },
    });
  }, [modelId, inputUsd, outputUsd, cachedUsd, thinkingUsd, longThreshold, longMultiplier]);

  const duplicateModelExists = useMemo(() => {
    const trimmed = modelId.trim().toLowerCase();
    if (!trimmed) return false;
    return existingModels.some((m) => m.modelId.toLowerCase() === trimmed);
  }, [existingModels, modelId]);

  const filteredTeams = useMemo(() => {
    const q = teamSearch.trim().toLowerCase();
    if (!q) return loadedTeams;
    return loadedTeams.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.teamId.toLowerCase().includes(q) ||
        (t.buName ?? '').toLowerCase().includes(q),
    );
  }, [loadedTeams, teamSearch]);

  function handleSelectSource(next: SourceChoice) {
    setSourceChoice(next);
    setStepError(null);
    setInCatalogPresetSource(null);
    if (next === 'vertex_model_garden_maas') {
      const nextProv: ModelProvider = VERTEX_MAAS_PROVIDERS.includes(provider) ? provider : 'google';
      setProvider(nextProv);
      setWireProtocol(defaultWireProtocolFor(next, nextProv));
      setVertexLocation((prev) => prev || 'global');
      setCredentialId('');
      setEphemeralVaultKey('');
    } else if (next === 'vertex_dedicated_endpoint') {
      setProvider('meta');
      setWireProtocol('openai');
      setVertexLocation(readiness?.defaultGcpRegion || 'us-central1');
      setCredentialId('');
      setEphemeralVaultKey('');
    } else {
      const nextProv: ModelProvider = EXTERNAL_PROVIDERS.includes(provider)
        ? provider
        : 'anthropic';
      setProvider(nextProv);
      setWireProtocol(defaultWireProtocolFor(next, nextProv));
      // Auto-select first verified credential matching provider if available
      const matching = credentials.find(
        (c) => c.provider === nextProv && c.status !== 'disabled',
      );
      setCredentialId(matching?.credentialId ?? '');
      setEphemeralVaultKey('');
    }
  }

  function applyModelGardenPreset(preset: ModelGardenPreset) {
    const alreadyInCatalog = existingModels.some(
      (m) => m.modelId.toLowerCase() === preset.modelId.toLowerCase(),
    );
    const resolvedModelId = alreadyInCatalog
      ? suggestUniqueAlias(preset.modelId, existingModels)
      : preset.modelId;

    setProvider(preset.provider);
    setTier(preset.tier);
    setModelId(resolvedModelId);
    setDisplayName(alreadyInCatalog ? `${preset.displayName} (Pilot)` : preset.displayName);
    setUpstreamModelId(preset.upstreamModelId);
    setVertexLocation(preset.defaultLocation || 'global');
    setWireProtocol(preset.wireProtocol);
    setInputUsd(String(preset.inputUsdPer1m));
    setOutputUsd(String(preset.outputUsdPer1m));
    setCachedUsd(String(preset.cachedInputUsdPer1m));
    setThinkingUsd(String(preset.thinkingOutputUsdPer1m));
    setLongThreshold(String(preset.longContextThreshold));
    setLongMultiplier(String(preset.longContextMultiplier));
    setInCatalogPresetSource(alreadyInCatalog ? preset.modelId : null);
    setStepError(null);
  }

  function applyDedicatedEndpoint(ep: ModelGardenDedicatedEndpoint) {
    setVertexEndpointId(ep.endpointId);
    setVertexLocation(ep.location || readiness?.defaultGcpRegion || 'us-central1');
    if (!displayName.trim()) {
      setDisplayName(ep.displayName);
    }
    if (!modelId.trim()) {
      setModelId(slugifyModelAlias(ep.displayName || `vertex-ep-${ep.endpointId}`));
    }
    setStepError(null);
  }

  function handleExternalProviderChange(nextProv: ModelProvider) {
    setProvider(nextProv);
    setWireProtocol(defaultWireProtocolFor('external_provider_key', nextProv));
    const defaults = defaultPricingForTier(tier);
    setInputUsd(defaults.input);
    setOutputUsd(defaults.output);
    setCachedUsd(defaults.cached);
    setThinkingUsd(defaults.thinking);
    const matching = credentials.find((c) => c.provider === nextProv && c.status !== 'disabled');
    setCredentialId(matching?.credentialId ?? '');
    setEphemeralVaultKey('');
    setStepError(null);
  }

  function openInlineCredentialCreator() {
    setInlineCredOpen(true);
    setInlineCredStorageMode('gcp_secret_manager');
    setInlineCredName(`${formatProviderLabel(provider)} Key`);
    setInlineCredSecretRef(
      readiness?.defaultGcpProjectId
        ? `projects/${readiness.defaultGcpProjectId}/secrets/agy-ext-${provider}-prod/versions/latest`
        : '',
    );
    setInlineCredApiKey('');
    setShowInlineCredApiKey(false);
    setInlineCredApiBase(apiBase.trim());
    setInlineCredApiVersion('2024-10-21');
    setInlineCredTestRes(null);
    setInlineCredError(null);
  }

  async function handleTestInlineCredential() {
    setInlineCredError(null);
    if (inlineCredStorageMode === 'gcp_secret_manager') {
      const trimmedRef = inlineCredSecretRef.trim();
      if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmedRef) || !trimmedRef.includes('/secrets/agy-ext-')) {
        setInlineCredError(
          'Secret Manager ref must match projects/<project>/secrets/agy-ext-<name>/versions/latest.',
        );
        return;
      }
    } else {
      if (!allowManagedVaultApiKeys) {
        setInlineCredError('Managed Encrypted Vault keys are disabled by enterprise policy.');
        return;
      }
      if (inlineCredApiKey.trim().length < 4) {
        setInlineCredError('Enter an API key (minimum 4 characters) to test connectivity.');
        return;
      }
    }
    const candidateBase = inlineCredApiBase.trim() || apiBase.trim();
    if (candidateBase && !isSafeHttpsIssuerUrl(candidateBase)) {
      setInlineCredError('API Base URL must be a public https:// endpoint.');
      return;
    }

    setInlineCredTesting(true);
    try {
      const res = await testProviderCredential({
        provider,
        storageMode: inlineCredStorageMode,
        ...(inlineCredStorageMode === 'gcp_secret_manager'
          ? { secretManagerRef: inlineCredSecretRef.trim() }
          : { apiKey: inlineCredApiKey.trim() }),
        ...(candidateBase ? { apiBase: candidateBase } : {}),
        ...(provider === 'azure_openai' && inlineCredApiVersion.trim()
          ? { apiVersion: inlineCredApiVersion.trim() }
          : {}),
        persistStatus: false,
      });
      setInlineCredTestRes(res);
      if (!res.ok) {
        setInlineCredError(res.message);
      }
    } catch (err) {
      setInlineCredError(err instanceof Error ? err.message : 'Credential test failed');
      setInlineCredTestRes(null);
    } finally {
      setInlineCredTesting(false);
    }
  }

  async function handleSaveInlineCredential() {
    setInlineCredError(null);
    if (inlineCredName.trim().length < 2) {
      setInlineCredError('Enter a credential Display Name (at least 2 characters).');
      return;
    }
    if (inlineCredStorageMode === 'gcp_secret_manager') {
      const trimmedRef = inlineCredSecretRef.trim();
      if (!SAFE_SECRET_MANAGER_REF_REGEX.test(trimmedRef) || !trimmedRef.includes('/secrets/agy-ext-')) {
        setInlineCredError(
          'Secret Manager ref must match projects/<project>/secrets/agy-ext-<name>/versions/latest.',
        );
        return;
      }
    } else {
      if (!allowManagedVaultApiKeys) {
        setInlineCredError('Managed Encrypted Vault keys are disabled by enterprise policy.');
        return;
      }
      if (inlineCredApiKey.trim().length < 4) {
        setInlineCredError('Enter a valid external API key (minimum 4 characters).');
        return;
      }
    }
    const candidateBase = inlineCredApiBase.trim() || apiBase.trim();
    if (candidateBase && !isSafeHttpsIssuerUrl(candidateBase)) {
      setInlineCredError('API Base URL must be a public https:// endpoint.');
      return;
    }

    setInlineCredSaving(true);
    try {
      const created = await createProviderCredential({
        name: inlineCredName.trim(),
        provider,
        storageMode: inlineCredStorageMode,
        ...(inlineCredStorageMode === 'gcp_secret_manager'
          ? { secretManagerRef: inlineCredSecretRef.trim() }
          : { apiKey: inlineCredApiKey.trim() }),
        apiBase: candidateBase || null,
        apiVersion:
          provider === 'azure_openai' && inlineCredApiVersion.trim()
            ? inlineCredApiVersion.trim()
            : null,
        ...(inlineCredTestRes?.ok ? { verifyLive: true } : {}),
      });

      // Keep in-memory session key ONLY when Encrypted Vault was used so Step 4 remote probe works seamlessly
      if (inlineCredStorageMode === 'litellm_encrypted_vault' && allowManagedVaultApiKeys) {
        setEphemeralVaultKey(inlineCredApiKey.trim());
      } else {
        setEphemeralVaultKey('');
      }
      setInlineCredApiKey('');
      setShowInlineCredApiKey(false);

      await loadVaultCredentials();
      setCredentialId(created.credentialId);
      if (created.apiBase && !apiBase.trim()) {
        setApiBase(created.apiBase);
      }
      setInlineCredOpen(false);
      pushToast({
        variant: 'success',
        title: `Bound credential "${created.name}"`,
        description: 'Credential saved to Vault and selected for this model.',
      });
    } catch (err) {
      setInlineCredError(err instanceof Error ? err.message : 'Unable to save credential');
    } finally {
      setInlineCredSaving(false);
    }
  }

  function validateStep2(): boolean {
    setStepError(null);
    const trimmedId = modelId.trim();
    if (!MODEL_ID_REGEX.test(trimmedId)) {
      setStepError(
        'Gateway Model ID must be 2–64 characters using lowercase letters, digits, ".", "_", or "-".',
      );
      return false;
    }
    if (duplicateModelExists) {
      setStepError(`Model ID "${trimmedId}" already exists in the catalog. Choose a unique alias.`);
      return false;
    }
    if (displayName.trim().length < 2) {
      setStepError('Enter a Display Name (at least 2 characters).');
      return false;
    }

    for (const [label, val] of [
      ['Model ID', trimmedId],
      ['Upstream Model ID', upstreamModelId],
      ['Vertex Project', vertexProject],
      ['Vertex Endpoint ID', vertexEndpointId],
      ['API Base URL', apiBase],
    ]) {
      if (val && containsEnvInterpolation(val)) {
        setStepError(
          `${label} cannot contain environment variable interpolation (os.environ/ or \${...}).`,
        );
        return false;
      }
    }

    if (sourceChoice === 'vertex_model_garden_maas') {
      if (vertexProject.trim() && !GCP_PROJECT_ID_REGEX.test(vertexProject.trim())) {
        setStepError('GCP Project ID must be a valid lowercase Google Cloud project ID.');
        return false;
      }
      if (!upstreamModelId.trim()) {
        setStepError(
          'Enter the Upstream Publisher Model ID (or click a Model Garden preset chip above).',
        );
        return false;
      }
    } else if (sourceChoice === 'vertex_dedicated_endpoint') {
      if (vertexProject.trim() && !GCP_PROJECT_ID_REGEX.test(vertexProject.trim())) {
        setStepError('GCP Project ID must be a valid lowercase Google Cloud project ID.');
        return false;
      }
      if (!vertexEndpointId.trim()) {
        setStepError('Enter a Vertex AI Dedicated Endpoint ID (or pick a discovered endpoint).');
        return false;
      }
    } else {
      if (!credentialId.trim()) {
        setStepError(
          'Select an external Provider Credential or click "+ Add Credential Inline" to create one.',
        );
        return false;
      }
      if (!upstreamModelId.trim()) {
        setStepError('Enter the Upstream Model ID expected by the external provider.');
        return false;
      }
      const effectiveBase = apiBase.trim() || selectedCredential?.apiBase || '';
      if ((provider === 'azure_openai' || provider === 'custom_openai') && !effectiveBase) {
        setStepError(`An https:// API Base URL is required for ${formatProviderLabel(provider)}.`);
        return false;
      }
      if (apiBase.trim() && !isSafeHttpsIssuerUrl(apiBase.trim())) {
        setStepError(
          'API Base URL must be a public https:// endpoint (localhost, RFC1918, and cloud metadata IPs are blocked).',
        );
        return false;
      }
    }
    return true;
  }

  function validateStep3(): boolean {
    setStepError(null);
    const inVal = Number(inputUsd);
    const outVal = Number(outputUsd);
    const cacheVal = Number(cachedUsd);
    const thinkVal = Number(thinkingUsd);
    const threshVal = Number(longThreshold);
    const multVal = Number(longMultiplier);

    if (!Number.isFinite(inVal) || inVal < 0 || inVal > 10_000) {
      setStepError('Input USD / 1M tokens must be between 0 and 10,000.');
      return false;
    }
    if (!Number.isFinite(outVal) || outVal < 0 || outVal > 10_000) {
      setStepError('Output USD / 1M tokens must be between 0 and 10,000.');
      return false;
    }
    if (!Number.isFinite(cacheVal) || cacheVal < 0 || cacheVal > 10_000) {
      setStepError('Cached Input USD / 1M tokens must be between 0 and 10,000.');
      return false;
    }
    if (!Number.isFinite(thinkVal) || thinkVal < 0 || thinkVal > 10_000) {
      setStepError('Thinking Output USD / 1M tokens must be between 0 and 10,000.');
      return false;
    }
    if (!Number.isFinite(threshVal) || threshVal < 0 || threshVal > 10_000_000) {
      setStepError('Long-Context Threshold must be between 0 and 10,000,000 tokens.');
      return false;
    }
    if (!Number.isFinite(multVal) || multVal < 1 || multVal > 20) {
      setStepError('Long-Context Multiplier must be between 1.0 and 20.0.');
      return false;
    }
    return true;
  }

  function togglePilotTeam(teamId: string) {
    setSelectedPilotTeamIds((prev) =>
      prev.includes(teamId) ? prev.filter((id) => id !== teamId) : [...prev, teamId],
    );
  }

  const canPublishFinal = useMemo(() => {
    if (publishing) return false;
    if (egressBoundary === 'external_egress' && !complianceAcknowledged) return false;
    if (lifecycleStatus === 'draft') return true;
    if (!preFlightCompleted || !effectiveVerificationToken) return false;
    if (lifecycleStatus === 'pilot' && loadedTeams.length > 0 && selectedPilotTeamIds.length === 0) {
      return false;
    }
    return true;
  }, [
    publishing,
    egressBoundary,
    complianceAcknowledged,
    lifecycleStatus,
    preFlightCompleted,
    effectiveVerificationToken,
    loadedTeams.length,
    selectedPilotTeamIds.length,
  ]);

  async function handlePublishModel() {
    setPublishError(null);
    if (!validateStep2() || !validateStep3()) {
      setPublishError('Please resolve validation errors in earlier steps before publishing.');
      return;
    }

    const isDraftSave = lifecycleStatus === 'draft';
    if (!isDraftSave && (!preFlightCompleted || !effectiveVerificationToken)) {
      setPublishError(
        'A fresh, completed Step 4 Pre-Flight verification token is required before publishing to Pilot or Active.',
      );
      return;
    }
    if (egressBoundary === 'external_egress' && !complianceAcknowledged) {
      setPublishError(
        'Confirm the InfoSec & Data Residency Acknowledgement checkbox for external egress models.',
      );
      return;
    }
    if (lifecycleStatus === 'pilot' && loadedTeams.length > 0 && selectedPilotTeamIds.length === 0) {
      setPublishError('Select at least one Pilot team before publishing in Pilot stage.');
      return;
    }

    setPublishing(true);
    try {
      const created = await createModel({
        modelId: modelId.trim(),
        displayName: displayName.trim(),
        provider,
        tier,
        enabled: !isDraftSave,
        inputUsdPer1m: Number(inputUsd),
        outputUsdPer1m: Number(outputUsd),
        cachedInputUsdPer1m: Number(cachedUsd) || 0,
        thinkingOutputUsdPer1m: Number(thinkingUsd) || 0,
        longContextThreshold: Math.round(Number(longThreshold) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
        downgradeTargetModelId: downgradeTarget.trim() || null,
        deploymentBackend,
        wireProtocol,
        upstreamModelId: upstreamModelId.trim() || null,
        vertexProject:
          sourceChoice !== 'external_provider_key' ? vertexProject.trim() || null : null,
        vertexLocation:
          sourceChoice !== 'external_provider_key' ? vertexLocation.trim() || null : null,
        vertexEndpointId:
          sourceChoice === 'vertex_dedicated_endpoint' ? vertexEndpointId.trim() || null : null,
        apiBase: sourceChoice === 'external_provider_key' ? apiBase.trim() || null : null,
        credentialId:
          sourceChoice === 'external_provider_key' ? credentialId.trim() || null : null,
        credentialName:
          sourceChoice === 'external_provider_key' ? (selectedCredential?.name ?? null) : null,
        lifecycleStatus,
        egressBoundary,
        billingReconciliation,
        pilotTeamIds: lifecycleStatus === 'pilot' ? selectedPilotTeamIds : [],
        verificationToken: effectiveVerificationToken ?? undefined,
        enforcePreFlightCheck: !isDraftSave,
        complianceAcknowledged:
          egressBoundary === 'external_egress' ? complianceAcknowledged : undefined,
        ...(sourceChoice === 'external_provider_key' &&
        allowManagedVaultApiKeys &&
        ephemeralVaultKey.trim()
          ? { inlineApiKey: ephemeralVaultKey.trim() }
          : {}),
      });

      setEphemeralVaultKey('');
      setShowEphemeralVaultKey(false);
      await onCreated(created);
      pushToast({
        variant: 'success',
        title: isDraftSave
          ? `Saved "${created.displayName}" as Inactive Draft`
          : `Published "${created.displayName}" (${lifecycleStatus.toUpperCase()})`,
        description: isDraftSave
          ? 'Model saved to catalog as an inactive draft. Complete pre-flight verification before promoting.'
          : 'Registered on LiteLLM OSS Gateway, synced live to Redis (agy:model:*), and ready for governed inference.',
      });
      onClose();
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to publish model');
    } finally {
      setPublishing(false);
    }
  }

  if (!open) return null;

  const passedChecksCount = testResult?.checks.filter((c) => c.status === 'pass').length ?? 0;
  const warnChecksCount = testResult?.checks.filter((c) => c.status === 'warn').length ?? 0;
  const totalChecksCount = testResult?.totalChecks ?? testResult?.checks.length ?? 0;

  const readinessOverallBadge: { label: string; tone: 'healthy' | 'alert' | 'blocked' } =
    readiness?.overallStatus === 'blocked'
      ? { label: 'Blocked', tone: 'blocked' }
      : readiness?.overallStatus === 'degraded'
        ? { label: 'Degraded', tone: 'alert' }
        : { label: 'Ready', tone: 'healthy' };

  const selectedSourceLabel =
    sourceChoice === 'vertex_model_garden_maas'
      ? 'Vertex AI Model Garden (MaaS)'
      : sourceChoice === 'vertex_dedicated_endpoint'
        ? 'Vertex AI Dedicated Endpoint'
        : 'External Provider — Custom API Key';

  const preFlightGateInfo: {
    label: string;
    tone: 'healthy' | 'alert' | 'blocked' | 'neutral';
    signal: 'healthy' | 'medium' | 'high' | 'info';
    detail: string;
  } = testingCandidate
    ? {
        label: 'Checking…',
        tone: 'neutral',
        signal: 'info',
        detail: 'Running 5-stage live verification probe…',
      }
    : preFlightCompleted
      ? {
          label: 'Completed ✓',
          tone: 'healthy',
          signal: 'healthy',
          detail: `${passedChecksCount}/${totalChecksCount} checks passed · ${formatCountdownSeconds(verificationRemainingSec)} left`,
        }
      : testError || (testResult && !isTestStale && !isVerificationExpired)
        ? {
            label: 'Failed',
            tone: 'blocked',
            signal: 'high',
            detail: 'Fix failed critical checks in Step 4 before Pilot or GA publish.',
          }
        : isTestStale || isVerificationExpired
          ? {
              label: 'Re-check Needed',
              tone: 'alert',
              signal: 'medium',
              detail: isTestStale
                ? 'Config changed after last check — re-run Step 4.'
                : 'Verification token expired — re-run Step 4.',
            }
          : {
              label: 'Pending',
              tone: 'neutral',
              signal: 'info',
              detail: 'Required before publishing to Pilot or Org-Wide GA.',
            };

  const liveSummarySidebar = (
    <aside
      data-testid="model-wizard-live-summary"
      aria-label="Live model configuration summary"
      className="rounded-xl border border-line bg-paper p-4 space-y-3.5 text-xs lg:sticky lg:top-0"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
          Live Summary
        </span>
        <StatusTag
          label={egressBoundary === 'in_perimeter_gcp' ? 'IN-PERIMETER' : 'EXTERNAL'}
          tone={egressBoundary === 'in_perimeter_gcp' ? 'healthy' : 'alert'}
          mono
        />
      </div>

      {/* Live Pre-Flight Status Gate */}
      <div
        data-testid="wizard-summary-preflight-gate"
        className={`rounded-lg border p-2.5 space-y-1 ${
          preFlightCompleted
            ? 'border-status-healthy-border bg-positive-soft/35'
            : preFlightGateInfo.tone === 'blocked'
              ? 'border-status-blocked-border bg-status-blocked-bg/35'
              : preFlightGateInfo.tone === 'alert'
                ? 'border-status-alert-border bg-status-alert-bg/35'
                : 'border-line bg-card'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
            Pre-Flight Gate
          </span>
          <span className="inline-flex items-center gap-1.5">
            <SignalStrengthBars level={preFlightGateInfo.signal} />
            <StatusTag label={preFlightGateInfo.label} tone={preFlightGateInfo.tone} />
          </span>
        </div>
        <p className="text-[11px] leading-snug text-mid">{preFlightGateInfo.detail}</p>
      </div>

      {/* Live Configuration Properties */}
      <dl className="divide-y divide-line/80 text-xs">
        <div className="py-2 first:pt-0">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted">Route ID</dt>
          <dd className="mt-0.5 truncate font-mono-tabular font-semibold text-ink">
            {modelId.trim() || <span className="font-normal text-muted">Not set yet</span>}
          </dd>
          {displayName.trim() ? (
            <dd className="truncate text-[11px] text-mid">{displayName.trim()}</dd>
          ) : null}
        </div>

        <div className="py-2">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
            Backend &amp; Auth
          </dt>
          <dd className="mt-0.5 font-medium text-ink">{selectedSourceLabel}</dd>
          <dd className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
            {sourceChoice === 'external_provider_key'
              ? selectedCredential?.name || 'No credential selected'
              : `Keyless ADC · ${vertexLocation || 'global'}`}
          </dd>
        </div>

        <div className="py-2">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
            Wire Protocol
          </dt>
          <dd className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono-tabular">
            <span className="rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-semibold text-ink uppercase">
              {wireProtocol}
            </span>
            <span className="text-[11px] text-mid">
              {formatProviderLabel(provider)} · {formatTierLabel(tier)}
            </span>
          </dd>
        </div>

        <div className="py-2">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
            Pricing (/1M)
          </dt>
          <dd className="mt-0.5 font-mono-tabular font-semibold text-ink">
            {formatModelRate(Number(inputUsd) || 0)}{' '}
            <span className="font-normal text-muted">/</span>{' '}
            {formatModelRate(Number(outputUsd) || 0)}
          </dd>
          <dd className="font-mono-tabular text-[11px] text-muted">
            Cache{' '}
            <span className="font-medium text-positive">
              {formatModelRate(Number(cachedUsd) || 0)}
            </span>
          </dd>
          <dd className="mt-0.5 truncate font-mono-tabular text-[10.5px] text-status-downgraded">
            90% → {downgradeTarget.trim() || 'Economy floor'}
          </dd>
        </div>

        <div className="pt-2">
          <dt className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
            Target Rollout
          </dt>
          <dd className="mt-0.5 font-medium text-ink">
            {lifecycleStatus === 'pilot'
              ? `Pilot (${pluralize(selectedPilotTeamIds.length, 'team')})`
              : lifecycleStatus === 'active'
                ? 'Active (Org-Wide GA)'
                : 'Draft (Saved, Inactive)'}
          </dd>
        </div>
      </dl>
    </aside>
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Onboard AI Model Wizard"
      data-testid="model-onboarding-wizard-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-3 backdrop-blur-[2px] dark:bg-black/65 sm:p-5"
      onClick={() => {
        if (!publishing) onClose();
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-line bg-card shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[16px] font-semibold text-ink">Onboard AI Model</h2>
              <StatusTag
                label={egressBoundary === 'in_perimeter_gcp' ? 'IN-PERIMETER GCP' : 'EXTERNAL EGRESS'}
                tone={egressBoundary === 'in_perimeter_gcp' ? 'healthy' : 'alert'}
                mono
              />
            </div>
            <p className="mt-0.5 text-xs text-mid">
              Configure endpoint, credentials, and FinOps pricing — live pre-flight verification must
              complete before publishing.
            </p>
          </div>
          <button
            type="button"
            data-testid="model-wizard-close"
            disabled={publishing}
            onClick={onClose}
            aria-label="Close model onboarding wizard"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
          >
            <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        {/* Top Prerequisite Readiness Strip */}
        <section
          aria-label="Platform prerequisite readiness"
          data-testid="model-wizard-readiness-strip"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-card px-6 py-2.5 text-[11px]"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[10.5px] font-semibold tracking-[0.05em] text-muted uppercase">
              Readiness:
            </span>
            {loadingReadiness && !readiness ? (
              <span className="inline-flex items-center gap-1.5 text-mid">
                <RefreshCw className="h-3 w-3 animate-spin text-plot" strokeWidth={1.75} aria-hidden="true" />
                Checking Gateway, Redis, ADC, Model Armor &amp; Vault…
              </span>
            ) : readiness ? (
              <>
                <StatusTag label={readinessOverallBadge.label} tone={readinessOverallBadge.tone} />
                {readiness.checks.map((chk) => (
                  <span
                    key={chk.id}
                    data-testid={`readiness-chip-${chk.id}`}
                    title={`${chk.detail}${chk.remediation ? ` — ${chk.remediation}` : ''}`}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium ${readinessChipTone(chk.status)}`}
                  >
                    {renderReadinessDot(chk.status)}
                    <span>{READINESS_SHORT_LABELS[chk.id] ?? chk.label}</span>
                  </span>
                ))}
              </>
            ) : (
              <StatusTag label="Readiness Unavailable" tone="neutral" />
            )}
          </div>
          <button
            type="button"
            disabled={loadingReadiness}
            onClick={() => void loadReadiness()}
            aria-label="Refresh platform readiness"
            title="Re-check platform prerequisites"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${loadingReadiness ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            Re-check
          </button>
        </section>

        {/* Preline Segmented 5-Step Progress Indicator Bar */}
        <nav
          aria-label="Model onboarding wizard steps"
          className="border-b border-line bg-paper px-6 py-3"
        >
          <div className="flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto whitespace-nowrap no-scrollbar rounded-xl border border-line bg-well/70 p-1 sm:grid sm:grid-cols-5">
            {WIZARD_STEPS.map((item) => {
              const isCurrent = step === item.step;
              const isComplete = item.step < step;
              const canJump =
                item.step < step ||
                (item.step === 2 && step === 1) ||
                (item.step === 5 && (preFlightCompleted || draftBypassSelected));

              return (
                <button
                  key={item.step}
                  type="button"
                  data-testid={`model-wizard-step-${item.step}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  disabled={!canJump && !isCurrent}
                  onClick={() => {
                    if (isCurrent) return;
                    setStepError(null);
                    if (item.step < step) {
                      setStep(item.step);
                    } else if (item.step === 2 && step === 1) {
                      setStep(2);
                    } else if (item.step === 5 && (preFlightCompleted || draftBypassSelected)) {
                      setStep(5);
                    }
                  }}
                  className={`flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                    isCurrent
                      ? 'bg-card font-semibold text-ink shadow-[var(--shadow-ledger)] ring-1 ring-plot/30'
                      : isComplete
                        ? 'font-medium text-ink hover:bg-card/70'
                        : 'text-muted disabled:cursor-not-allowed disabled:opacity-60'
                  }`}
                >
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono-tabular text-[10.5px] font-semibold ${
                      isCurrent
                        ? 'bg-plot text-white'
                        : isComplete
                          ? 'bg-positive text-white'
                          : 'border border-line bg-card text-muted'
                    }`}
                  >
                    {isComplete ? <Check className="h-3 w-3" strokeWidth={2.25} aria-hidden="true" /> : item.step}
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        {/* Scrollable Step Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {readiness?.overallStatus === 'blocked' ? (
            <div
              role="alert"
              data-testid="model-wizard-readiness-blocked-alert"
              className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/65 px-3.5 py-2.5 text-xs text-status-blocked"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <div>
                <p className="font-semibold">Critical platform prerequisite blocked</p>
                <p className="mt-0.5 text-ink">
                  {readiness.checks
                    .filter((c) => c.severity === 'critical' && c.status === 'fail')
                    .map((c) => `${c.label}: ${c.detail}`)
                    .join(' · ')}
                </p>
              </div>
            </div>
          ) : null}

          {stepError ? (
            <div
              role="alert"
              data-testid="model-wizard-step-error"
              className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
              <span className="leading-relaxed">{stepError}</span>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 1: CHOOSE MODEL SOURCE & EGRESS BOUNDARY                   */}
          {/* =============================================================== */}
          {step === 1 ? (
            <div data-testid="model-wizard-panel-1" className="space-y-5">
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  Choose Model Source &amp; Egress Boundary
                </h3>
                <p className="mt-0.5 text-xs text-mid">
                  Select where inference runs. In-perimeter Vertex AI sources run keyless via GCP
                  ADC and reconcile against Cloud Billing Export automatically.
                </p>
              </div>

              <div
                role="radiogroup"
                aria-label="Model deployment source"
                className="grid grid-cols-1 gap-3.5 md:grid-cols-3"
              >
                {/* Card 1: Vertex AI Model Garden MaaS */}
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceChoice === 'vertex_model_garden_maas'}
                  data-testid="source-card-vertex_model_garden_maas"
                  onClick={() => handleSelectSource('vertex_model_garden_maas')}
                  className={`flex flex-col justify-between rounded-xl border p-4 text-left transition-colors ${
                    sourceChoice === 'vertex_model_garden_maas'
                      ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                      : 'border-line bg-card hover:bg-surface-hover'
                  }`}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-status-healthy-border bg-positive-soft text-positive">
                        <Cloud className="h-4 w-4" strokeWidth={1.75} />
                      </span>
                      <StatusTag label="RECOMMENDED" tone="healthy" mono />
                    </div>
                    <div>
                      <p className="text-[13px] font-semibold text-ink">
                        Vertex AI Model Garden (MaaS / Publisher)
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-mid">
                        1P Gemini 4 and 3P publisher models (Claude, GPT, Llama, DeepSeek, Mistral)
                        hosted inside GCP Vertex AI.
                      </p>
                    </div>
                  </div>
                  <div className="mt-3.5 flex flex-wrap gap-1 border-t border-line/70 pt-3">
                    <StatusTag label="In-Perimeter GCP" tone="healthy" />
                    <StatusTag label="Keyless ADC" tone="cobalt" />
                    <StatusTag label="Single GCP Invoice" tone="neutral" />
                  </div>
                </button>

                {/* Card 2: Vertex AI Dedicated Endpoint */}
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceChoice === 'vertex_dedicated_endpoint'}
                  data-testid="source-card-vertex_dedicated_endpoint"
                  onClick={() => handleSelectSource('vertex_dedicated_endpoint')}
                  className={`flex flex-col justify-between rounded-xl border p-4 text-left transition-colors ${
                    sourceChoice === 'vertex_dedicated_endpoint'
                      ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                      : 'border-line bg-card hover:bg-surface-hover'
                  }`}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-accent-border bg-accent-subtle text-plot">
                        <Server className="h-4 w-4" strokeWidth={1.75} />
                      </span>
                      <StatusTag label="SELF-HOSTED GCP" tone="cobalt" mono />
                    </div>
                    <div>
                      <p className="text-[13px] font-semibold text-ink">
                        Vertex AI Dedicated Endpoint
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-mid">
                        Custom fine-tuned or open-weight models deployed to a dedicated Vertex AI
                        Endpoint in your project.
                      </p>
                    </div>
                  </div>
                  <div className="mt-3.5 flex flex-wrap gap-1 border-t border-line/70 pt-3">
                    <StatusTag label="In-Perimeter GCP" tone="healthy" />
                    <StatusTag label="Keyless ADC" tone="cobalt" />
                    <StatusTag label="Custom / Fine-Tuned" tone="neutral" />
                  </div>
                </button>

                {/* Card 3: External Provider Custom API Key */}
                <button
                  type="button"
                  role="radio"
                  aria-checked={sourceChoice === 'external_provider_key'}
                  data-testid="source-card-external_provider_key"
                  onClick={() => handleSelectSource('external_provider_key')}
                  className={`flex flex-col justify-between rounded-xl border p-4 text-left transition-colors ${
                    sourceChoice === 'external_provider_key'
                      ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                      : 'border-line bg-card hover:bg-surface-hover'
                  }`}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-status-alert-border bg-status-alert-bg/70 text-status-alert">
                        <Globe className="h-4 w-4" strokeWidth={1.75} />
                      </span>
                      <StatusTag label="EXTERNAL EGRESS" tone="alert" mono />
                    </div>
                    <div>
                      <p className="text-[13px] font-semibold text-ink">
                        External Provider — Custom API Key
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-mid">
                        Direct vendor APIs (Anthropic, OpenAI, xAI, Azure OpenAI, DeepSeek, Mistral)
                        or custom OpenAI-compatible gateways.
                      </p>
                    </div>
                  </div>
                  <div className="mt-3.5 flex flex-wrap gap-1 border-t border-line/70 pt-3">
                    <StatusTag label="External Egress" tone="alert" />
                    <StatusTag label="Vaulted / Secret Mgr" tone="neutral" />
                    <StatusTag label="Separate Billing" tone="neutral" />
                  </div>
                </button>
              </div>

              {/* Boundary & Governance Preview */}
              <div className="rounded-xl border border-line bg-paper p-4 text-xs">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                      Egress Boundary
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {egressBoundary === 'in_perimeter_gcp'
                        ? 'In-Perimeter GCP VPC'
                        : 'External Public Internet Egress'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                      Authentication
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {sourceChoice === 'external_provider_key'
                        ? 'GCP Secret Manager (agy-ext-*) or Encrypted Vault'
                        : 'Keyless Gateway Service Account ADC'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">
                      FinOps Reconciliation
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {billingReconciliation === 'gcp_billing_export'
                        ? 'GCP Cloud Billing Export (PAYG)'
                        : 'Gateway Estimated Only (Separate Vendor Invoice)'}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEPS 2-5: PRELINE CMS SPLIT WITH LIVE SUMMARY SIDEBAR (lg+)    */}
          {/* =============================================================== */}
          {step >= 2 ? (
            <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_250px]">
              <div className="min-w-0 space-y-5">
          {/* =============================================================== */}
          {/* STEP 2: ENDPOINT & CREDENTIAL CONFIGURATION (TAILORED)          */}
          {/* =============================================================== */}
          {step === 2 ? (
            <div data-testid="model-wizard-panel-2" className="space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">
                    {selectedSourceLabel} — Endpoint &amp;{' '}
                    {sourceChoice === 'external_provider_key' ? 'Credential' : 'Routing'}
                  </h3>
                  <p className="mt-0.5 text-xs text-mid">
                    {sourceChoice === 'vertex_model_garden_maas'
                      ? 'Pick a Model Garden preset or discover live publisher models from your GCP project.'
                      : sourceChoice === 'vertex_dedicated_endpoint'
                        ? 'Select a discovered Vertex AI Dedicated Endpoint or enter its Endpoint ID directly.'
                        : 'Bind a vaulted external provider credential and configure upstream routing.'}
                  </p>
                </div>
                {sourceChoice !== 'external_provider_key' ? (
                  <button
                    type="button"
                    data-testid="btn-discover-model-garden"
                    disabled={discoveringGarden}
                    onClick={() => void runDiscoverGarden(vertexProject, vertexLocation, true)}
                    className="ledger-btn-secondary h-8 px-3 text-xs text-plot"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${discoveringGarden ? 'animate-spin' : ''}`}
                      strokeWidth={1.75}
                    />
                    {discoveringGarden
                      ? 'Discovering…'
                      : sourceChoice === 'vertex_model_garden_maas'
                        ? 'Discover Live from Model Garden'
                        : 'Discover Live Endpoints'}
                  </button>
                ) : null}
              </div>

              {/* --- MODE A: VERTEX AI MODEL GARDEN (MaaS) --- */}
              {sourceChoice === 'vertex_model_garden_maas' ? (
                <>
                  {/* Searchable Preset Chips Panel */}
                  <div className="rounded-xl border border-line bg-paper p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Sparkles className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                        <span className="text-xs font-semibold text-ink">
                          Model Garden Quick-Fill Presets
                        </span>
                        {discoveryStatus ? (
                          <StatusTag
                            label={
                              discoveryStatus === 'live' ? 'LIVE VERTEX DISCOVERY' : 'CURATED PRESETS'
                            }
                            tone={discoveryStatus === 'live' ? 'healthy' : 'cobalt'}
                            mono
                          />
                        ) : null}
                      </div>
                      <div className="relative w-full sm:w-64">
                        <Search
                          className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          aria-label="Search Model Garden presets or publishers"
                          data-testid="model-garden-preset-search"
                          placeholder="Search models or publishers…"
                          value={presetSearch}
                          onChange={(e) => setPresetSearch(e.target.value)}
                          className="preline-search-soft h-8 min-h-0 pl-8 text-xs"
                        />
                      </div>
                    </div>

                    {/* Family Filter Chips */}
                    <div
                      role="group"
                      aria-label="Filter presets by model family"
                      className="flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto whitespace-nowrap no-scrollbar"
                    >
                      {PRESET_FAMILIES.map((fam) => (
                        <button
                          key={fam.key}
                          type="button"
                          aria-pressed={presetFamily === fam.key}
                          onClick={() => setPresetFamily(fam.key)}
                          className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            presetFamily === fam.key
                              ? 'border-accent-border bg-accent-subtle text-plot'
                              : 'border-line bg-card text-mid hover:bg-well hover:text-ink'
                          }`}
                        >
                          {fam.label}
                        </button>
                      ))}
                    </div>

                    {/* Selectable Preset Chips */}
                    {filteredPresets.length > 0 ? (
                      <div
                        data-testid="model-garden-preset-list"
                        className="grid max-h-[220px] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2"
                      >
                        {filteredPresets.slice(0, 24).map((p) => {
                          const alreadyInCatalog = existingModels.some(
                            (m) => m.modelId.toLowerCase() === p.modelId.toLowerCase(),
                          );
                          const isSelected =
                            modelId.trim() === p.modelId ||
                            (alreadyInCatalog && inCatalogPresetSource === p.modelId);
                          return (
                            <button
                              key={p.modelId}
                              type="button"
                              data-testid={`preset-chip-${p.modelId}`}
                              title={
                                alreadyInCatalog
                                  ? `Already in catalog — selecting pre-fills a custom alias (e.g. ${p.modelId}-pilot) to avoid duplicate ID errors`
                                  : p.description
                              }
                              onClick={() => applyModelGardenPreset(p)}
                              className={`flex flex-col justify-between rounded-lg border p-2.5 text-left transition-colors ${
                                isSelected
                                  ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                                  : alreadyInCatalog
                                    ? 'border-line bg-card/85 opacity-75 hover:border-plot/50 hover:bg-surface-hover hover:opacity-100'
                                    : 'border-line bg-card hover:border-plot/50 hover:bg-surface-hover'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-1.5">
                                <span className="truncate text-xs font-semibold text-ink">
                                  {p.displayName}
                                </span>
                                <span className="shrink-0 font-mono-tabular text-[10px] text-muted">
                                  {formatModelRate(p.inputUsdPer1m)}/{formatModelRate(p.outputUsdPer1m)}
                                </span>
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px] text-muted">
                                <span>{formatProviderLabel(p.provider)}</span>
                                <span>·</span>
                                <span className="font-mono-tabular">{p.defaultLocation}</span>
                                {p.isLiveDiscovered ? (
                                  <StatusTag label="LIVE" tone="healthy" mono />
                                ) : null}
                                {alreadyInCatalog ? (
                                  <StatusTag label="IN CATALOG" tone="neutral" mono />
                                ) : null}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="rounded-lg border border-dashed border-line bg-card px-3 py-4 text-center text-xs text-muted">
                        {discoveringGarden
                          ? 'Loading Model Garden presets…'
                          : 'No presets match that filter — enter a custom Vertex AI publisher model below.'}
                      </p>
                    )}

                    {discoveryMessage ? (
                      <p className="text-[11px] text-muted">{discoveryMessage}</p>
                    ) : null}
                  </div>

                  {/* Model Garden Endpoint Fields */}
                  <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-vertex-project" className="ledger-label">
                          GCP Project ID
                        </label>
                        <input
                          id="wiz-vertex-project"
                          data-testid="wiz-vertex-project"
                          type="text"
                          placeholder="my-gcp-project-id"
                          value={vertexProject}
                          onChange={(e) => setVertexProject(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        <p className="ledger-hint">
                          Auto-filled from Control Plane readiness; uses Gateway keyless ADC.
                        </p>
                      </div>
                      <div>
                        <label htmlFor="wiz-vertex-location" className="ledger-label">
                          Vertex AI Region
                        </label>
                        <select
                          id="wiz-vertex-location"
                          data-testid="wiz-vertex-location"
                          value={vertexLocation}
                          onChange={(e) => setVertexLocation(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        >
                          {Array.from(new Set([...VERTEX_MAAS_REGIONS, vertexLocation]))
                            .filter(Boolean)
                            .map((loc) => (
                              <option key={loc} value={loc}>
                                {loc}
                              </option>
                            ))}
                        </select>
                        <p className="ledger-hint">
                          Use <code className="font-mono-tabular">global</code> for Gemini 4 &amp;
                          global MaaS routes, or regional endpoints.
                        </p>
                      </div>
                    </div>

                    <div>
                      <label htmlFor="wiz-upstream-model" className="ledger-label">
                        Upstream Publisher Model ID
                      </label>
                      <input
                        id="wiz-upstream-model"
                        data-testid="wiz-upstream-model"
                        type="text"
                        placeholder="vertex_ai/claude-sonnet-5-5"
                        value={upstreamModelId}
                        onChange={(e) => setUpstreamModelId(e.target.value)}
                        className="ledger-input font-mono-tabular text-xs"
                      />
                      <p className="ledger-hint">
                        LiteLLM Vertex AI publisher route identifier (e.g.{' '}
                        <code className="font-mono-tabular">vertex_ai/gemini-4-neon</code> or{' '}
                        <code className="font-mono-tabular">
                          vertex_ai/deepseek-ai/deepseek-r1-0528-maas
                        </code>
                        ).
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-model-id" className="ledger-label">
                          Gateway Model ID Alias
                        </label>
                        <input
                          id="wiz-model-id"
                          data-testid="wiz-model-id"
                          type="text"
                          placeholder="claude-sonnet-5-5"
                          value={modelId}
                          onChange={(e) => {
                            setModelId(e.target.value);
                            setInCatalogPresetSource(null);
                          }}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        {duplicateModelExists ? (
                          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-status-blocked">
                            <span>
                              Already exists in catalog — append a custom suffix (e.g.{' '}
                              <code className="font-mono-tabular">-pilot</code>).
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setModelId(suggestUniqueAlias(modelId.trim(), existingModels))
                              }
                              className="font-semibold text-plot underline underline-offset-2 hover:text-blue-5"
                            >
                              Use {suggestUniqueAlias(modelId.trim(), existingModels)}
                            </button>
                          </p>
                        ) : inCatalogPresetSource ? (
                          <p className="mt-1 text-[11px] text-mid">
                            <code className="font-mono-tabular text-ink">
                              {inCatalogPresetSource}
                            </code>{' '}
                            is already in catalog — pre-filled custom alias with{' '}
                            <code className="font-mono-tabular text-ink">-pilot</code> suffix to
                            avoid duplicate ID errors.
                          </p>
                        ) : (
                          <p className="ledger-hint">
                            Alias exposed to Antigravity clients &amp; MDM configs.
                          </p>
                        )}
                      </div>
                      <div>
                        <label htmlFor="wiz-display-name" className="ledger-label">
                          Display Name
                        </label>
                        <input
                          id="wiz-display-name"
                          data-testid="wiz-display-name"
                          type="text"
                          placeholder="Claude Sonnet 5.5"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          className="ledger-input text-xs"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <div>
                        <label htmlFor="wiz-provider-maas" className="ledger-label">
                          Publisher / Provider
                        </label>
                        <select
                          id="wiz-provider-maas"
                          value={provider}
                          onChange={(e) => {
                            const next = e.target.value as ModelProvider;
                            setProvider(next);
                            setWireProtocol(
                              defaultWireProtocolFor('vertex_model_garden_maas', next),
                            );
                          }}
                          className="ledger-input text-xs"
                        >
                          {VERTEX_MAAS_PROVIDERS.map((p) => (
                            <option key={p} value={p}>
                              {formatProviderLabel(p)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="wiz-tier-maas" className="ledger-label">
                          Model Tier
                        </label>
                        <select
                          id="wiz-tier-maas"
                          value={tier}
                          onChange={(e) => setTier(e.target.value as ModelTier)}
                          className="ledger-input text-xs"
                        >
                          <option value="flash_lite">Flash-Lite</option>
                          <option value="flash">Flash</option>
                          <option value="pro">Pro</option>
                          <option value="frontier">Frontier</option>
                        </select>
                      </div>
                      <div>
                        <label htmlFor="wiz-wire-maas" className="ledger-label">
                          Wire Protocol
                        </label>
                        <select
                          id="wiz-wire-maas"
                          value={wireProtocol}
                          onChange={(e) => setWireProtocol(e.target.value as ModelWireProtocol)}
                          className="ledger-input font-mono-tabular text-xs"
                        >
                          <option value="genai">genai (Native Vertex Gemini)</option>
                          <option value="anthropic">anthropic (Messages API)</option>
                          <option value="openai">openai (Chat Completions)</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}

              {/* --- MODE B: VERTEX AI DEDICATED ENDPOINT --- */}
              {sourceChoice === 'vertex_dedicated_endpoint' ? (
                <>
                  {dedicatedEndpoints.length > 0 ? (
                    <div className="rounded-xl border border-line bg-paper p-4 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-ink">
                          Live Discovered Dedicated Endpoints ({dedicatedEndpoints.length})
                        </span>
                        <StatusTag label="LIVE VERTEX" tone="healthy" mono />
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {dedicatedEndpoints.map((ep) => {
                          const selected = vertexEndpointId.trim() === ep.endpointId;
                          return (
                            <button
                              key={ep.resourceName}
                              type="button"
                              data-testid={`dedicated-ep-${ep.endpointId}`}
                              onClick={() => applyDedicatedEndpoint(ep)}
                              className={`flex flex-col rounded-lg border p-3 text-left transition-colors ${
                                selected
                                  ? 'border-plot bg-accent-subtle/60 ring-1 ring-plot/25'
                                  : 'border-line bg-card hover:border-plot/50'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-semibold text-ink">
                                  {ep.displayName}
                                </span>
                                <span className="font-mono-tabular text-[10.5px] text-muted">
                                  {ep.location}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-mid">
                                Endpoint ID: {ep.endpointId} · {ep.deployedModelsCount} deployed
                              </p>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-endpoint-id" className="ledger-label">
                          Vertex AI Endpoint ID
                        </label>
                        <input
                          id="wiz-endpoint-id"
                          data-testid="wiz-endpoint-id"
                          type="text"
                          placeholder="1234567890123456789"
                          value={vertexEndpointId}
                          onChange={(e) => setVertexEndpointId(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        <p className="ledger-hint">
                          Numeric Endpoint ID or full{' '}
                          <code className="font-mono-tabular">
                            projects/.../locations/.../endpoints/...
                          </code>{' '}
                          resource name.
                        </p>
                      </div>
                      <div>
                        <label htmlFor="wiz-dedicated-wire" className="ledger-label">
                          Endpoint Wire Protocol
                        </label>
                        <select
                          id="wiz-dedicated-wire"
                          data-testid="wiz-dedicated-wire"
                          value={wireProtocol}
                          onChange={(e) => setWireProtocol(e.target.value as ModelWireProtocol)}
                          className="ledger-input font-mono-tabular text-xs"
                        >
                          <option value="openai">openai (vLLM / OpenAI-Compatible OpenAPI)</option>
                          <option value="genai">genai (Vertex AI Native GenerateContent)</option>
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-dedicated-project" className="ledger-label">
                          GCP Project ID
                        </label>
                        <input
                          id="wiz-dedicated-project"
                          data-testid="wiz-dedicated-project"
                          type="text"
                          placeholder="my-gcp-project-id"
                          value={vertexProject}
                          onChange={(e) => setVertexProject(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                      </div>
                      <div>
                        <label htmlFor="wiz-dedicated-location" className="ledger-label">
                          Vertex AI Region
                        </label>
                        <select
                          id="wiz-dedicated-location"
                          data-testid="wiz-dedicated-location"
                          value={vertexLocation}
                          onChange={(e) => setVertexLocation(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        >
                          {Array.from(new Set([...VERTEX_DEDICATED_REGIONS, vertexLocation]))
                            .filter(Boolean)
                            .map((loc) => (
                              <option key={loc} value={loc}>
                                {loc}
                              </option>
                            ))}
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-dedicated-model-id" className="ledger-label">
                          Gateway Model ID Alias
                        </label>
                        <input
                          id="wiz-dedicated-model-id"
                          data-testid="wiz-model-id"
                          type="text"
                          placeholder="llama-4-custom-ft"
                          value={modelId}
                          onChange={(e) => setModelId(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        {duplicateModelExists ? (
                          <p className="mt-1 text-[11px] font-medium text-status-blocked">
                            Model ID already exists in catalog.
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label htmlFor="wiz-dedicated-display" className="ledger-label">
                          Display Name
                        </label>
                        <input
                          id="wiz-dedicated-display"
                          data-testid="wiz-display-name"
                          type="text"
                          placeholder="Llama 4 Fine-Tuned (Internal)"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          className="ledger-input text-xs"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <div>
                        <label htmlFor="wiz-dedicated-upstream" className="ledger-label">
                          Served Model Name (Optional)
                        </label>
                        <input
                          id="wiz-dedicated-upstream"
                          type="text"
                          placeholder="meta-llama/Llama-4-Scout"
                          value={upstreamModelId}
                          onChange={(e) => setUpstreamModelId(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                      </div>
                      <div>
                        <label htmlFor="wiz-dedicated-provider" className="ledger-label">
                          Model Family / Provider
                        </label>
                        <select
                          id="wiz-dedicated-provider"
                          value={provider}
                          onChange={(e) => setProvider(e.target.value as ModelProvider)}
                          className="ledger-input text-xs"
                        >
                          {VERTEX_MAAS_PROVIDERS.concat(['custom_openai']).map((p) => (
                            <option key={p} value={p}>
                              {formatProviderLabel(p)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="wiz-dedicated-tier" className="ledger-label">
                          Model Tier
                        </label>
                        <select
                          id="wiz-dedicated-tier"
                          value={tier}
                          onChange={(e) => setTier(e.target.value as ModelTier)}
                          className="ledger-input text-xs"
                        >
                          <option value="flash_lite">Flash-Lite</option>
                          <option value="flash">Flash</option>
                          <option value="pro">Pro</option>
                          <option value="frontier">Frontier</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}

              {/* --- MODE C: EXTERNAL PROVIDER — CUSTOM API KEY --- */}
              {sourceChoice === 'external_provider_key' ? (
                <div className="space-y-4">
                  {/* Provider + Credential Vault Picker */}
                  <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-ext-provider" className="ledger-label">
                          External Provider
                        </label>
                        <select
                          id="wiz-ext-provider"
                          data-testid="wiz-ext-provider"
                          value={provider}
                          onChange={(e) =>
                            handleExternalProviderChange(e.target.value as ModelProvider)
                          }
                          className="ledger-input text-xs"
                        >
                          {EXTERNAL_PROVIDERS.map((p) => (
                            <option key={p} value={p}>
                              {formatProviderLabel(p)}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <label htmlFor="wiz-ext-credential" className="ledger-label mb-0">
                            Provider Credential (Vault)
                          </label>
                          <button
                            type="button"
                            data-testid="btn-toggle-inline-credential"
                            onClick={() => {
                              if (inlineCredOpen) {
                                setInlineCredOpen(false);
                                setInlineCredApiKey('');
                              } else {
                                openInlineCredentialCreator();
                              }
                            }}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-plot hover:text-blue-5"
                          >
                            <Plus className="h-3 w-3" strokeWidth={2} />
                            {inlineCredOpen ? 'Cancel Inline Add' : 'Add Credential Inline'}
                          </button>
                        </div>
                        <select
                          id="wiz-ext-credential"
                          data-testid="wiz-ext-credential"
                          disabled={loadingCredentials}
                          value={credentialId}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            setCredentialId(nextId);
                            setEphemeralVaultKey('');
                            const chosen = credentials.find((c) => c.credentialId === nextId);
                            if (chosen?.apiBase && !apiBase.trim()) {
                              setApiBase(chosen.apiBase);
                            }
                          }}
                          className="ledger-input text-xs"
                        >
                          <option value="">
                            {loadingCredentials
                              ? 'Loading vault credentials…'
                              : sortedExternalCredentials.length === 0
                                ? '— No credentials yet (add inline) —'
                                : '— Select a vaulted credential —'}
                          </option>
                          {sortedExternalCredentials.map((c) => (
                            <option key={c.credentialId} value={c.credentialId}>
                              {c.name} ({formatProviderLabel(c.provider)} ·{' '}
                              {c.storageMode === 'gcp_secret_manager'
                                ? 'Secret Mgr'
                                : (c.maskedKeyPreview ?? 'Vault')}
                              )
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Selected Credential Metadata Pill */}
                    {selectedCredential ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 py-2 text-[11px]">
                        <div className="flex flex-wrap items-center gap-2">
                          <KeyRound className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                          <span className="font-semibold text-ink">{selectedCredential.name}</span>
                          <StatusTag
                            label={
                              selectedCredential.storageMode === 'gcp_secret_manager'
                                ? 'GCP Secret Manager'
                                : 'Encrypted Vault'
                            }
                            tone={
                              selectedCredential.storageMode === 'gcp_secret_manager'
                                ? 'cobalt'
                                : 'alert'
                            }
                          />
                          <span className="font-mono-tabular text-mid">
                            {selectedCredential.secretManagerRef ||
                              selectedCredential.maskedKeyPreview ||
                              'masked'}
                          </span>
                        </div>
                        <StatusTag
                          label={selectedCredential.status.toUpperCase()}
                          tone={
                            selectedCredential.status === 'verified'
                              ? 'healthy'
                              : selectedCredential.status === 'error'
                                ? 'blocked'
                                : 'alert'
                          }
                          mono
                        />
                      </div>
                    ) : null}

                    {/* Optional write-only binding key when using Encrypted Vault on a new route */}
                    {selectedCredential?.storageMode === 'litellm_encrypted_vault' &&
                    allowManagedVaultApiKeys &&
                    !inlineCredOpen ? (
                      <div className="rounded-lg border border-status-alert-border bg-status-alert-bg/35 p-3 space-y-2 text-xs">
                        <label htmlFor="wiz-ephemeral-vault-key" className="ledger-label text-ink">
                          One-Time API Key for Live Gateway Probe &amp; Binding (Encrypted Vault)
                        </label>
                        <div className="relative">
                          <input
                            id="wiz-ephemeral-vault-key"
                            data-testid="wiz-ephemeral-vault-key"
                            type={showEphemeralVaultKey ? 'text' : 'password'}
                            autoComplete="new-password"
                            spellCheck={false}
                            placeholder="Paste key once if remote LiteLLM Gateway requires route registration…"
                            value={ephemeralVaultKey}
                            onChange={(e) => setEphemeralVaultKey(e.target.value)}
                            className="ledger-input pr-10 font-mono-tabular text-xs"
                          />
                          <button
                            type="button"
                            aria-label={showEphemeralVaultKey ? 'Hide key' : 'Show key'}
                            onClick={() => setShowEphemeralVaultKey((prev) => !prev)}
                            className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                          >
                            {showEphemeralVaultKey ? (
                              <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                            ) : (
                              <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                            )}
                          </button>
                        </div>
                        <p className="text-[11px] text-mid">
                          Control Plane never stores plaintext vault keys. Use a{' '}
                          <code className="font-mono-tabular">GCP Secret Manager (agy-ext-*)</code>{' '}
                          credential for zero-key reuse across multiple models.
                        </p>
                      </div>
                    ) : null}

                    {/* Inline Add Credential Creator */}
                    {inlineCredOpen ? (
                      <div
                        data-testid="wizard-inline-credential-form"
                        className="rounded-xl border border-accent-border bg-card p-4 space-y-3.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-ink">
                            Create &amp; Bind External Credential ({formatProviderLabel(provider)})
                          </span>
                          <StatusTag label="SAVES TO VAULT" tone="cobalt" mono />
                        </div>

                        {inlineCredError ? (
                          <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/60 px-3 py-2 text-xs text-status-blocked">
                            {inlineCredError}
                          </div>
                        ) : null}

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <button
                            type="button"
                            onClick={() => {
                              setInlineCredStorageMode('gcp_secret_manager');
                              setInlineCredApiKey('');
                              setInlineCredTestRes(null);
                            }}
                            className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                              inlineCredStorageMode === 'gcp_secret_manager'
                                ? 'border-plot bg-accent-subtle/50 font-semibold text-ink'
                                : 'border-line bg-paper text-mid'
                            }`}
                          >
                            GCP Secret Manager (<code className="font-mono-tabular">agy-ext-*</code>)
                          </button>
                          <button
                            type="button"
                            disabled={!allowManagedVaultApiKeys}
                            onClick={() => {
                              if (!allowManagedVaultApiKeys) return;
                              setInlineCredStorageMode('litellm_encrypted_vault');
                              setInlineCredTestRes(null);
                            }}
                            className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                              !allowManagedVaultApiKeys
                                ? 'cursor-not-allowed border-line bg-paper text-muted opacity-60'
                                : inlineCredStorageMode === 'litellm_encrypted_vault'
                                  ? 'border-plot bg-accent-subtle/50 font-semibold text-ink'
                                  : 'border-line bg-paper text-mid'
                            }`}
                          >
                            Encrypted Vault{' '}
                            {!allowManagedVaultApiKeys ? '(Disabled by Policy)' : '(LITELLM_SALT_KEY)'}
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label htmlFor="inline-cred-name" className="ledger-label">
                              Credential Name
                            </label>
                            <input
                              id="inline-cred-name"
                              data-testid="inline-cred-name"
                              type="text"
                              value={inlineCredName}
                              onChange={(e) => setInlineCredName(e.target.value)}
                              className="ledger-input text-xs"
                            />
                          </div>
                          <div>
                            <label htmlFor="inline-cred-base" className="ledger-label">
                              API Base (Optional)
                            </label>
                            <input
                              id="inline-cred-base"
                              type="url"
                              placeholder="https://..."
                              value={inlineCredApiBase}
                              onChange={(e) => setInlineCredApiBase(e.target.value)}
                              className="ledger-input font-mono-tabular text-xs"
                            />
                          </div>
                        </div>

                        {inlineCredStorageMode === 'gcp_secret_manager' ? (
                          <div>
                            <label htmlFor="inline-cred-ref" className="ledger-label">
                              GCP Secret Manager Ref
                            </label>
                            <input
                              id="inline-cred-ref"
                              data-testid="inline-cred-ref"
                              type="text"
                              placeholder={`projects/${readiness?.defaultGcpProjectId || 'my-project'}/secrets/agy-ext-${provider}-prod/versions/latest`}
                              value={inlineCredSecretRef}
                              onChange={(e) => setInlineCredSecretRef(e.target.value)}
                              className="ledger-input font-mono-tabular text-xs"
                            />
                          </div>
                        ) : (
                          <div>
                            <label htmlFor="inline-cred-key" className="ledger-label">
                              Write-Only Provider API Key
                            </label>
                            <div className="relative">
                              <input
                                id="inline-cred-key"
                                data-testid="inline-cred-key"
                                type={showInlineCredApiKey ? 'text' : 'password'}
                                autoComplete="new-password"
                                spellCheck={false}
                                placeholder="sk-..."
                                value={inlineCredApiKey}
                                onChange={(e) => setInlineCredApiKey(e.target.value)}
                                className="ledger-input pr-10 font-mono-tabular text-xs"
                              />
                              <button
                                type="button"
                                aria-label={showInlineCredApiKey ? 'Hide key' : 'Show key'}
                                onClick={() => setShowInlineCredApiKey((prev) => !prev)}
                                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
                              >
                                {showInlineCredApiKey ? (
                                  <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                                )}
                              </button>
                            </div>
                          </div>
                        )}

                        {provider === 'azure_openai' ? (
                          <div>
                            <label htmlFor="inline-cred-version" className="ledger-label">
                              Azure API Version
                            </label>
                            <input
                              id="inline-cred-version"
                              type="text"
                              value={inlineCredApiVersion}
                              onChange={(e) => setInlineCredApiVersion(e.target.value)}
                              className="ledger-input font-mono-tabular text-xs"
                            />
                          </div>
                        ) : null}

                        {inlineCredTestRes ? (
                          <div
                            className={`rounded-lg border px-3 py-2 text-xs ${
                              inlineCredTestRes.ok
                                ? 'border-status-healthy-border bg-positive-soft/45 text-ink'
                                : 'border-status-blocked-border bg-status-blocked-bg/45 text-status-blocked'
                            }`}
                          >
                            <span className="font-semibold">
                              {inlineCredTestRes.ok ? 'Verified' : 'Failed'} (
                              {formatLatency(inlineCredTestRes.latencyMs)}):
                            </span>{' '}
                            {inlineCredTestRes.message}
                          </div>
                        ) : null}

                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={inlineCredTesting || inlineCredSaving}
                            onClick={() => void handleTestInlineCredential()}
                            className="ledger-btn-secondary h-8 px-3 text-xs text-plot"
                          >
                            <Play className="h-3 w-3" strokeWidth={1.75} />
                            {inlineCredTesting ? 'Testing…' : 'Test Key Live'}
                          </button>
                          <button
                            type="button"
                            data-testid="btn-save-inline-credential"
                            disabled={inlineCredSaving || inlineCredTesting}
                            onClick={() => void handleSaveInlineCredential()}
                            className="ledger-btn-primary h-8 px-3 text-xs"
                          >
                            <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                            {inlineCredSaving ? 'Saving…' : 'Save & Bind Credential'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* External Model Endpoint & Alias Fields */}
                  <div className="rounded-xl border border-line bg-paper p-4 space-y-4">
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div>
                        <label htmlFor="wiz-ext-upstream" className="ledger-label">
                          Upstream Model ID
                        </label>
                        <input
                          id="wiz-ext-upstream"
                          data-testid="wiz-upstream-model"
                          type="text"
                          placeholder={EXTERNAL_UPSTREAM_PLACEHOLDERS[provider]}
                          value={upstreamModelId}
                          onChange={(e) => setUpstreamModelId(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        <p className="ledger-hint">
                          Exact model or Azure deployment name passed to{' '}
                          {formatProviderLabel(provider)}.
                        </p>
                      </div>
                      <div>
                        <label htmlFor="wiz-ext-wire" className="ledger-label">
                          Wire Protocol
                        </label>
                        <select
                          id="wiz-ext-wire"
                          data-testid="wiz-ext-wire"
                          value={wireProtocol}
                          onChange={(e) => setWireProtocol(e.target.value as ModelWireProtocol)}
                          className="ledger-input font-mono-tabular text-xs"
                        >
                          <option value="openai">openai (OpenAI Chat Completions)</option>
                          <option value="anthropic">anthropic (Anthropic Messages API)</option>
                          <option value="genai">genai (Google GenAI)</option>
                        </select>
                      </div>
                    </div>

                    <div>
                      <label htmlFor="wiz-ext-apibase" className="ledger-label">
                        API Base URL Override{' '}
                        {provider === 'azure_openai' || provider === 'custom_openai'
                          ? '(Required if not set on credential)'
                          : '(Optional)'}
                      </label>
                      <input
                        id="wiz-ext-apibase"
                        data-testid="wiz-ext-apibase"
                        type="url"
                        placeholder={
                          selectedCredential?.apiBase
                            ? `Inherited from credential: ${selectedCredential.apiBase}`
                            : 'https://api.example.com/v1'
                        }
                        value={apiBase}
                        onChange={(e) => setApiBase(e.target.value)}
                        className="ledger-input font-mono-tabular text-xs"
                      />
                      <p className="ledger-hint">
                        SSRF Guard: public <code className="font-mono-tabular">https://</code>{' '}
                        endpoints only.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <div>
                        <label htmlFor="wiz-ext-model-id" className="ledger-label">
                          Gateway Model ID Alias
                        </label>
                        <input
                          id="wiz-ext-model-id"
                          data-testid="wiz-model-id"
                          type="text"
                          placeholder="ext-gpt-4.1"
                          value={modelId}
                          onChange={(e) => setModelId(e.target.value)}
                          className="ledger-input font-mono-tabular text-xs"
                        />
                        {duplicateModelExists ? (
                          <p className="mt-1 text-[11px] font-medium text-status-blocked">
                            Already exists in catalog.
                          </p>
                        ) : null}
                      </div>
                      <div>
                        <label htmlFor="wiz-ext-display" className="ledger-label">
                          Display Name
                        </label>
                        <input
                          id="wiz-ext-display"
                          data-testid="wiz-display-name"
                          type="text"
                          placeholder="GPT-4.1 (Direct OpenAI)"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                          className="ledger-input text-xs"
                        />
                      </div>
                      <div>
                        <label htmlFor="wiz-ext-tier" className="ledger-label">
                          Model Tier
                        </label>
                        <select
                          id="wiz-ext-tier"
                          value={tier}
                          onChange={(e) => setTier(e.target.value as ModelTier)}
                          className="ledger-input text-xs"
                        >
                          <option value="flash_lite">Flash-Lite</option>
                          <option value="flash">Flash</option>
                          <option value="pro">Pro</option>
                          <option value="frontier">Frontier</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 3: FINOPS TOKEN PRICING & 90% DOWNGRADE GUARDRAILS         */}
          {/* =============================================================== */}
          {step === 3 ? (
            <div data-testid="model-wizard-panel-3" className="space-y-5">
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  FinOps Token Pricing &amp; 90% Downgrade Guardrails
                </h3>
                <p className="mt-0.5 text-xs text-mid">
                  Rates sync to Redis (<code className="font-mono-tabular">agy:model:*</code>) in
                  micro-USD for real-time reservation, chargeback, and automatic 90% budget
                  downgrade enforcement.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-paper p-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label htmlFor="wiz-input-usd" className="ledger-label">
                    Input (USD / 1M)
                  </label>
                  <input
                    id="wiz-input-usd"
                    data-testid="wiz-input-usd"
                    type="number"
                    step="0.001"
                    min="0"
                    max="10000"
                    value={inputUsd}
                    onChange={(e) => setInputUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="wiz-output-usd" className="ledger-label">
                    Output (USD / 1M)
                  </label>
                  <input
                    id="wiz-output-usd"
                    data-testid="wiz-output-usd"
                    type="number"
                    step="0.001"
                    min="0"
                    max="10000"
                    value={outputUsd}
                    onChange={(e) => setOutputUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="wiz-cached-usd" className="ledger-label">
                    Cached Input (USD / 1M)
                  </label>
                  <input
                    id="wiz-cached-usd"
                    data-testid="wiz-cached-usd"
                    type="number"
                    step="0.001"
                    min="0"
                    max="10000"
                    value={cachedUsd}
                    onChange={(e) => setCachedUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="wiz-thinking-usd" className="ledger-label">
                    Thinking Output (USD / 1M)
                  </label>
                  <input
                    id="wiz-thinking-usd"
                    data-testid="wiz-thinking-usd"
                    type="number"
                    step="0.001"
                    min="0"
                    max="10000"
                    value={thinkingUsd}
                    onChange={(e) => setThinkingUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-paper p-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="wiz-long-threshold" className="ledger-label">
                    Long-Context Threshold (Tokens)
                  </label>
                  <input
                    id="wiz-long-threshold"
                    type="number"
                    step="1000"
                    min="0"
                    max="10000000"
                    value={longThreshold}
                    onChange={(e) => setLongThreshold(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="wiz-long-multiplier" className="ledger-label">
                    Long-Context Multiplier
                  </label>
                  <input
                    id="wiz-long-multiplier"
                    type="number"
                    step="0.1"
                    min="1"
                    max="20"
                    value={longMultiplier}
                    onChange={(e) => setLongMultiplier(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="wiz-downgrade-target" className="ledger-label">
                    90% Auto-Downgrade Target
                  </label>
                  <select
                    id="wiz-downgrade-target"
                    data-testid="wiz-downgrade-target"
                    value={downgradeTarget}
                    onChange={(e) => setDowngradeTarget(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  >
                    <option value="">None (Economy floor)</option>
                    {downgradeCandidates.map((m) => (
                      <option key={m.modelId} value={m.modelId}>
                        {m.modelId} ({formatTierLabel(m.tier)}
                        {!m.enabled ? ' · Disabled' : ''})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Live Sample Cost Estimator */}
              <div
                data-testid="model-wizard-cost-estimator"
                className="rounded-xl border border-line bg-card p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                  <div>
                    <p className="text-xs font-semibold text-ink">
                      Live Sample Request Cost Estimator
                    </p>
                    <p className="text-[11px] text-mid">
                      Simulated 100K input tokens (50% cached) + 4K output tokens
                    </p>
                  </div>
                  <StatusTag
                    label={
                      billingReconciliation === 'gcp_billing_export'
                        ? 'GCP BILLING EXPORT'
                        : 'GATEWAY ESTIMATED ONLY'
                    }
                    tone={billingReconciliation === 'gcp_billing_export' ? 'healthy' : 'alert'}
                    mono
                  />
                </div>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-lg border border-line bg-paper p-3">
                    <span className="block text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Estimated Request Cost
                    </span>
                    <p className="mt-1 font-mono-tabular text-lg font-semibold text-ink">
                      {formatCurrency(sampleCost.costUsd, 4)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-line bg-paper p-3">
                    <span className="block text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      50% Cache Savings
                    </span>
                    <p className="mt-1 font-mono-tabular text-lg font-semibold text-positive">
                      {formatCurrency(sampleCost.cacheSavingsUsd, 4)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-line bg-paper p-3">
                    <span className="block text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Catalog Rates Summary
                    </span>
                    <p className="mt-1 font-mono-tabular text-xs font-semibold text-ink">
                      {formatModelRate(Number(inputUsd) || 0)} in /{' '}
                      {formatModelRate(Number(outputUsd) || 0)} out
                    </p>
                    <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                      Cached: {formatModelRate(Number(cachedUsd) || 0)}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 4: PRE-FLIGHT STATUS CHECK & LIVE VERIFICATION (HARD GATE) */}
          {/* =============================================================== */}
          {step === 4 ? (
            <div data-testid="model-wizard-panel-4" className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-ink">
                    Pre-Flight Status Check &amp; Live Verification
                  </h3>
                  <p className="mt-0.5 text-xs text-mid">
                    Every critical check (platform readiness, SSRF &amp; route safety, credentials,
                    and live inference smoke test) must complete before publishing.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowProbeOptions((prev) => !prev)}
                    className="ledger-btn-secondary h-8 px-2.5 text-xs"
                  >
                    {showProbeOptions ? 'Hide Probe Prompt' : 'Edit Probe Prompt'}
                  </button>
                  <button
                    type="button"
                    data-testid="model-wizard-rerun-checks-btn"
                    disabled={testingCandidate}
                    onClick={() => void runCandidatePreFlight()}
                    className="ledger-btn-primary h-8 px-3 text-xs"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${testingCandidate ? 'animate-spin' : ''}`}
                      strokeWidth={1.75}
                    />
                    {testingCandidate ? 'Running Checks…' : 'Re-run All Checks'}
                  </button>
                </div>
              </div>

              {showProbeOptions ? (
                <div className="rounded-xl border border-line bg-paper p-3.5 space-y-2">
                  <label htmlFor="wiz-probe-prompt" className="ledger-label">
                    Live Smoke-Test Prompt
                  </label>
                  <textarea
                    id="wiz-probe-prompt"
                    rows={2}
                    value={probePrompt}
                    onChange={(e) => setProbePrompt(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              ) : null}

              {/* Completion Status Header */}
              {testingCandidate ? (
                <div
                  data-testid="model-wizard-preflight-loading"
                  aria-busy="true"
                  className="flex items-center gap-3 rounded-xl border border-line bg-paper px-4 py-4 text-xs"
                >
                  <RefreshCw className="h-4 w-4 animate-spin text-plot" strokeWidth={1.75} />
                  <div>
                    <p className="font-semibold text-ink">
                      Running 5-stage live pre-flight verification for{' '}
                      <code className="font-mono-tabular">{modelId.trim()}</code>…
                    </p>
                    <p className="mt-0.5 text-muted">
                      Validating platform readiness, SSRF rules, credential access, ephemeral
                      inference probe, and FinOps guardrails.
                    </p>
                  </div>
                </div>
              ) : testError ? (
                <div
                  role="alert"
                  data-testid="model-wizard-preflight-header"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-blocked-border bg-status-blocked-bg/60 px-4 py-3.5 text-xs"
                >
                  <div className="flex items-start gap-2.5">
                    <XCircle
                      className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked"
                      strokeWidth={2}
                    />
                    <div>
                      <p className="font-semibold text-status-blocked">
                        INCOMPLETE / FAILED — Pre-flight check request failed
                      </p>
                      <p className="mt-0.5 text-ink">{testError}</p>
                    </div>
                  </div>
                </div>
              ) : testResult ? (
                <div
                  data-testid="model-wizard-preflight-header"
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3.5 text-xs ${
                    preFlightCompleted
                      ? 'border-status-healthy-border bg-positive-soft/45'
                      : isTestStale || isVerificationExpired
                        ? 'border-status-alert-border bg-status-alert-bg/50'
                        : 'border-status-blocked-border bg-status-blocked-bg/55'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    {preFlightCompleted ? (
                      <CheckCircle2
                        className="mt-0.5 h-4 w-4 shrink-0 text-positive"
                        strokeWidth={2}
                      />
                    ) : isTestStale || isVerificationExpired ? (
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-status-alert"
                        strokeWidth={2}
                      />
                    ) : (
                      <XCircle
                        className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked"
                        strokeWidth={2}
                      />
                    )}
                    <div>
                      <p
                        className={`font-semibold ${
                          preFlightCompleted
                            ? 'text-positive'
                            : isTestStale || isVerificationExpired
                              ? 'text-status-alert'
                              : 'text-status-blocked'
                        }`}
                      >
                        {preFlightCompleted
                          ? `COMPLETED — ${passedChecksCount}/${totalChecksCount} Checks Passed${
                              warnChecksCount > 0 ? ` (${warnChecksCount} advisory)` : ''
                            }`
                          : isTestStale
                            ? 'INCOMPLETE — Inputs changed; Re-run Checks Required'
                            : isVerificationExpired
                              ? 'INCOMPLETE — Verification Token Expired; Re-run Checks Required'
                              : 'INCOMPLETE / FAILED — Fix issues before publishing'}
                      </p>
                      <p className="mt-0.5 text-mid">
                        {preFlightCompleted
                          ? 'Signed pre-flight verification token issued — ready for Step 5 Rollout & Publish.'
                          : isTestStale
                            ? 'Earlier steps were modified after the last live test; the previous verification token has been invalidated.'
                            : 'Resolve failed critical checks below (or return to Step 2) and re-run verification.'}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-[11px]">
                    <span className="rounded-md border border-line bg-card px-2 py-0.5 text-ink">
                      {formatLatency(testResult.totalLatencyMs)}
                    </span>
                    {preFlightCompleted && testResult.verificationExpiresAt ? (
                      <span
                        data-testid="model-wizard-token-countdown"
                        className="inline-flex items-center gap-1 rounded-md border border-status-healthy-border bg-card px-2 py-0.5 text-positive"
                      >
                        <Clock className="h-3 w-3" strokeWidth={1.75} />
                        Token valid · {formatCountdownSeconds(verificationRemainingSec)}
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {/* Check-by-Check Breakdown */}
              {testResult && testResult.checks.length > 0 ? (
                <div className="ledger-surface overflow-hidden">
                  <ul className="divide-y divide-line" data-testid="model-wizard-preflight-checks">
                    {testResult.checks.map((chk) => (
                      <li key={chk.id} className="px-4 py-3 text-xs space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {renderCheckStatusIcon(chk.status)}
                            <span className="font-semibold text-ink">{chk.label}</span>
                            <StatusTag
                              label={chk.severity === 'critical' ? 'CRITICAL' : 'ADVISORY'}
                              tone={
                                chk.severity === 'critical'
                                  ? chk.status === 'fail'
                                    ? 'blocked'
                                    : 'cobalt'
                                  : 'neutral'
                              }
                              mono
                            />
                          </div>
                          <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-muted">
                            {typeof chk.latencyMs === 'number' ? (
                              <span>{formatLatency(chk.latencyMs)}</span>
                            ) : null}
                            <StatusTag
                              label={chk.status.toUpperCase()}
                              tone={
                                chk.status === 'pass'
                                  ? 'healthy'
                                  : chk.status === 'warn'
                                    ? 'alert'
                                    : chk.status === 'fail'
                                      ? 'blocked'
                                      : 'neutral'
                              }
                              mono
                            />
                          </div>
                        </div>
                        <p className="pl-6 leading-relaxed text-mid">{chk.detail}</p>
                        {chk.remediation ? (
                          <div
                            className={`ml-6 rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed ${
                              chk.status === 'fail'
                                ? 'border-status-blocked-border bg-status-blocked-bg/40 text-ink'
                                : 'border-status-alert-border bg-status-alert-bg/40 text-ink'
                            }`}
                          >
                            <span className="font-semibold">Remediation: </span>
                            {chk.remediation}
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* Live Inference Output Preview & Token Cost */}
              {testResult && (testResult.probeResponseText || testResult.probeUsage) ? (
                <div
                  data-testid="model-wizard-probe-preview"
                  className="rounded-xl border border-line bg-paper p-4 space-y-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                      <Cpu className="h-3.5 w-3.5 text-plot" strokeWidth={1.75} />
                      Live Inference Probe Output
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusTag
                        label={`WIRE: ${testResult.detectedWireProtocol.toUpperCase()}`}
                        tone="cobalt"
                        mono
                      />
                      {testResult.probeUsage ? (
                        <span className="font-mono-tabular text-[11px] text-mid">
                          {formatTokens(testResult.probeUsage.inputTokens)} in /{' '}
                          {formatTokens(testResult.probeUsage.outputTokens)} out ·{' '}
                          <strong className="text-ink">
                            {formatCurrency(testResult.probeUsage.estimatedUsd, 6)}
                          </strong>
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {testResult.probeResponseText ? (
                    <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg border border-line bg-card p-3 font-mono-tabular text-[11.5px] leading-relaxed text-ink">
                      {testResult.probeResponseText}
                    </pre>
                  ) : null}
                </div>
              ) : null}

              {/* Explicit Inactive Draft Bypass Link */}
              {!preFlightCompleted ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-line bg-paper px-4 py-2.5 text-xs">
                  <span className="text-mid">
                    Publishing to Pilot or Active is locked until all critical checks pass.
                  </span>
                  <button
                    type="button"
                    data-testid="model-wizard-save-draft-link"
                    disabled={testingCandidate}
                    onClick={() => {
                      setDraftBypassSelected(true);
                      setLifecycleStatus('draft');
                      setStepError(null);
                      setStep(5);
                    }}
                    className="font-medium text-mid underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink disabled:opacity-50"
                  >
                    Save as Inactive Draft Only
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* =============================================================== */}
          {/* STEP 5: ROLLOUT SCOPE, COMPLIANCE SIGN-OFF & PUBLISH            */}
          {/* =============================================================== */}
          {step === 5 ? (
            <div data-testid="model-wizard-panel-5" className="space-y-5">
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  Rollout Scope, Compliance Sign-Off &amp; Publish
                </h3>
                <p className="mt-0.5 text-xs text-mid">
                  Choose initial rollout exposure, confirm governance boundaries, and register this
                  model into the live gateway catalog.
                </p>
              </div>

              {publishError ? (
                <div
                  role="alert"
                  data-testid="model-wizard-publish-error"
                  className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                  <span>{publishError}</span>
                </div>
              ) : null}

              {/* Pre-Flight Verification Stamp */}
              <div
                data-testid="model-wizard-review-verification-stamp"
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs ${
                  preFlightCompleted
                    ? 'border-status-healthy-border bg-positive-soft/45'
                    : 'border-status-alert-border bg-status-alert-bg/45'
                }`}
              >
                <div className="flex items-center gap-2">
                  {preFlightCompleted ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={2} />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-status-alert" strokeWidth={2} />
                  )}
                  <span className="font-semibold text-ink">
                    {preFlightCompleted
                      ? 'Pre-Flight Verification: COMPLETED'
                      : 'Draft-Only Mode — Pre-Flight Verification Not Completed'}
                  </span>
                </div>
                {preFlightCompleted ? (
                  <span className="font-mono-tabular text-[11px] text-positive">
                    {passedChecksCount}/{totalChecksCount} checks passed · Token expires in{' '}
                    {formatCountdownSeconds(verificationRemainingSec)}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setStep(4)}
                    className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                  >
                    Return to Step 4 Checks
                  </button>
                )}
              </div>

              {/* Rollout Stage Selector */}
              <div className="space-y-3">
                <span className="ledger-label">Rollout Stage</span>
                <div
                  className="grid grid-cols-1 gap-3 sm:grid-cols-3"
                  role="radiogroup"
                  aria-label="Model rollout stage"
                >
                  {/* Pilot */}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={lifecycleStatus === 'pilot'}
                    data-testid="rollout-stage-pilot"
                    disabled={!preFlightCompleted}
                    onClick={() => setLifecycleStatus('pilot')}
                    className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                      !preFlightCompleted
                        ? 'cursor-not-allowed border-line bg-paper opacity-55'
                        : lifecycleStatus === 'pilot'
                          ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                          : 'border-line bg-card hover:bg-surface-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        Pilot (Selected Teams Only)
                      </span>
                      <StatusTag label="RECOMMENDED" tone="cobalt" mono />
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-mid">
                      Restricts inference to selected pilot teams before promoting org-wide.
                    </p>
                  </button>

                  {/* Active GA */}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={lifecycleStatus === 'active'}
                    data-testid="rollout-stage-active"
                    disabled={!preFlightCompleted}
                    onClick={() => setLifecycleStatus('active')}
                    className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                      !preFlightCompleted
                        ? 'cursor-not-allowed border-line bg-paper opacity-55'
                        : lifecycleStatus === 'active'
                          ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                          : 'border-line bg-card hover:bg-surface-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        Active (Org-Wide GA)
                      </span>
                      <StatusTag label="GA" tone="healthy" mono />
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-mid">
                      Immediately enabled across all teams and included in MDM configs.
                    </p>
                  </button>

                  {/* Draft */}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={lifecycleStatus === 'draft'}
                    data-testid="rollout-stage-draft"
                    onClick={() => setLifecycleStatus('draft')}
                    className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                      lifecycleStatus === 'draft'
                        ? 'border-plot bg-accent-subtle/55 ring-1 ring-plot/25'
                        : 'border-line bg-card hover:bg-surface-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">
                        Draft (Saved, Inactive)
                      </span>
                      <StatusTag label="INACTIVE" tone="neutral" mono />
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-mid">
                      Saved in Control Plane catalog without exposing to developers or routing.
                    </p>
                  </button>
                </div>

                {/* Pilot Team Multi-Select Checkboxes */}
                {lifecycleStatus === 'pilot' && preFlightCompleted ? (
                  <div
                    data-testid="pilot-teams-selector"
                    className="rounded-xl border border-line bg-paper p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-ink">
                          Pilot Team Access ({selectedPilotTeamIds.length} selected)
                        </p>
                        <p className="text-[11px] text-mid">
                          Only members of checked teams can invoke{' '}
                          <code className="font-mono-tabular">{modelId.trim()}</code> during Pilot.
                        </p>
                      </div>
                      {loadedTeams.length > 6 ? (
                        <input
                          type="text"
                          aria-label="Filter pilot teams"
                          placeholder="Filter teams…"
                          value={teamSearch}
                          onChange={(e) => setTeamSearch(e.target.value)}
                          className="ledger-input h-8 min-h-0 w-48 text-xs"
                        />
                      ) : null}
                    </div>

                    {filteredTeams.length === 0 ? (
                      <p className="text-xs text-muted">
                        No teams found — switch to Active (Org-Wide GA) or create a team first.
                      </p>
                    ) : (
                      <div className="grid max-h-40 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
                        {filteredTeams.map((team) => {
                          const checked = selectedPilotTeamIds.includes(team.teamId);
                          return (
                            <label
                              key={team.teamId}
                              className={`flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-xs transition-colors ${
                                checked
                                  ? 'border-plot bg-accent-subtle/50 text-ink'
                                  : 'border-line bg-card text-mid hover:text-ink'
                              }`}
                            >
                              <input
                                type="checkbox"
                                data-testid={`pilot-team-checkbox-${team.teamId}`}
                                checked={checked}
                                onChange={() => togglePilotTeam(team.teamId)}
                                className="h-4 w-4 shrink-0 accent-plot"
                              />
                              <span className="min-w-0 truncate">
                                <strong className="font-medium text-ink">{team.name}</strong>
                                {team.buName ? (
                                  <span className="ml-1 text-[11px] text-muted">
                                    ({team.buName})
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>

              {/* Mandatory External Egress InfoSec & Data Residency Acknowledgement */}
              {egressBoundary === 'external_egress' ? (
                <label
                  data-testid="model-wizard-compliance-ack"
                  className="flex cursor-pointer items-start gap-3 rounded-xl border border-status-alert-border bg-status-alert-bg/45 p-4 text-xs text-ink"
                >
                  <input
                    id="wiz-compliance-ack"
                    data-testid="wiz-compliance-ack-checkbox"
                    type="checkbox"
                    checked={complianceAcknowledged}
                    onChange={(e) => setComplianceAcknowledged(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-plot"
                  />
                  <div className="space-y-1 leading-relaxed">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ShieldAlert className="h-3.5 w-3.5 text-status-alert" strokeWidth={2} />
                      <strong className="text-ink">
                        Mandatory InfoSec &amp; Data Residency Acknowledgement (External Egress)
                      </strong>
                    </div>
                    <p className="text-mid">
                      I acknowledge that inference traffic for{' '}
                      <code className="font-mono-tabular text-ink">{modelId.trim()}</code> exits the
                      GCP VPC perimeter to <strong>{formatProviderLabel(provider)}</strong>, vendor
                      billing is tracked as{' '}
                      <code className="font-mono-tabular">gateway_estimated_only</code> (outside GCP
                      Cloud Billing Export), and Model Armor DLP protections have been reviewed.
                    </p>
                  </div>
                </label>
              ) : null}

              {/* Executive Review Summary Card */}
              <div
                data-testid="model-wizard-review-summary"
                className="rounded-xl border border-line bg-paper p-5 space-y-4 text-xs"
              >
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Model &amp; Source
                    </p>
                    <p className="mt-1 font-semibold text-ink">{displayName.trim() || modelId}</p>
                    <p className="font-mono-tabular text-[11px] text-mid">{modelId.trim()}</p>
                    <p className="mt-0.5 text-[11px] text-muted">{selectedSourceLabel}</p>
                  </div>

                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Backend &amp; Wire Protocol
                    </p>
                    <p className="mt-1 font-mono-tabular font-semibold text-ink">
                      {deploymentBackend}
                    </p>
                    <p className="font-mono-tabular text-[11px] text-mid">
                      wire: {wireProtocol} · {formatProviderLabel(provider)} ({formatTierLabel(tier)})
                    </p>
                    <p className="mt-0.5 truncate font-mono-tabular text-[11px] text-muted">
                      {sourceChoice === 'vertex_dedicated_endpoint'
                        ? `endpoint: ${vertexEndpointId.trim()} (${vertexLocation})`
                        : sourceChoice === 'vertex_model_garden_maas'
                          ? `${upstreamModelId.trim()} (${vertexLocation})`
                          : upstreamModelId.trim()}
                    </p>
                  </div>

                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Credential (Masked)
                    </p>
                    {sourceChoice === 'external_provider_key' ? (
                      <>
                        <p className="mt-1 font-semibold text-ink">
                          {selectedCredential?.name ?? 'Selected Credential'}
                        </p>
                        <p className="truncate font-mono-tabular text-[11px] text-mid">
                          {selectedCredential?.secretManagerRef ||
                            selectedCredential?.maskedKeyPreview ||
                            'Masked Vault Secret'}
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="mt-1 font-semibold text-positive">
                          GCP Vertex AI ADC (Keyless)
                        </p>
                        <p className="font-mono-tabular text-[11px] text-mid">
                          Project: {vertexProject.trim() || readiness?.defaultGcpProjectId || 'Default'}
                        </p>
                      </>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 border-t border-line pt-4 sm:grid-cols-3">
                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Boundary &amp; Billing
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {egressBoundary === 'in_perimeter_gcp'
                        ? 'In-Perimeter GCP'
                        : 'External Egress'}
                    </p>
                    <p className="font-mono-tabular text-[11px] text-mid">
                      {billingReconciliation}
                    </p>
                  </div>

                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      FinOps Pricing &amp; Downgrade
                    </p>
                    <p className="mt-1 font-mono-tabular font-semibold text-ink">
                      {formatModelRate(Number(inputUsd) || 0)} in /{' '}
                      {formatModelRate(Number(outputUsd) || 0)} out
                    </p>
                    <p className="font-mono-tabular text-[11px] text-mid">
                      90% fallback: {downgradeTarget.trim() || 'Economy floor'}
                    </p>
                  </div>

                  <div>
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-muted">
                      Rollout Stage
                    </p>
                    <p className="mt-1 font-semibold text-ink">
                      {lifecycleStatus === 'pilot'
                        ? `Pilot (${pluralize(selectedPilotTeamIds.length, 'team')})`
                        : lifecycleStatus === 'active'
                          ? 'Active (Org-Wide GA)'
                          : 'Draft (Saved, Inactive)'}
                    </p>
                    <p className="text-[11px] text-mid">
                      {preFlightCompleted
                        ? 'Pre-Flight Verification: COMPLETED'
                        : 'Draft Only (Not Routed)'}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
              </div>
              {liveSummarySidebar}
            </div>
          ) : null}
        </div>

        {/* Sticky Footer Controls */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-paper px-6 py-3.5">
          <div>
            {step > 1 ? (
              <button
                type="button"
                data-testid="model-wizard-back-btn"
                disabled={publishing}
                onClick={() => {
                  setStepError(null);
                  setStep((prev) => Math.max(1, prev - 1) as WizardStep);
                }}
                className="ledger-btn-secondary"
              >
                <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
                Back
              </button>
            ) : (
              <button
                type="button"
                disabled={publishing}
                onClick={onClose}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            {step === 1 ? (
              <button
                type="button"
                data-testid="model-wizard-next-1"
                onClick={() => {
                  setStepError(null);
                  setStep(2);
                }}
                className="ledger-btn-primary"
              >
                Next: Endpoint &amp; Key
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 2 ? (
              <button
                type="button"
                data-testid="model-wizard-next-2"
                onClick={() => {
                  if (validateStep2()) setStep(3);
                }}
                className="ledger-btn-primary"
              >
                Next: Pricing &amp; Guardrails
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 3 ? (
              <button
                type="button"
                data-testid="model-wizard-next-3"
                onClick={() => {
                  if (validateStep3()) setStep(4);
                }}
                className="ledger-btn-primary"
              >
                Next: Pre-Flight Check
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 4 ? (
              <button
                type="button"
                data-testid="model-wizard-next-4"
                disabled={!preFlightCompleted || testingCandidate}
                onClick={() => {
                  setStepError(null);
                  setDraftBypassSelected(false);
                  if (lifecycleStatus === 'draft') {
                    setLifecycleStatus('pilot');
                  }
                  setStep(5);
                }}
                className="ledger-btn-primary"
              >
                Next: Rollout &amp; Publish
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : null}

            {step === 5 ? (
              <button
                type="button"
                id="btn-wizard-publish-model"
                data-testid="btn-wizard-publish-model"
                disabled={!canPublishFinal}
                onClick={() => void handlePublishModel()}
                className="ledger-btn-primary"
              >
                <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                {publishing
                  ? lifecycleStatus === 'draft'
                    ? 'Saving Draft…'
                    : 'Publishing & Syncing…'
                  : lifecycleStatus === 'draft'
                    ? 'Save Inactive Draft'
                    : 'Publish & Register Model'}
              </button>
            ) : null}
          </div>
        </footer>
      </div>
    </div>
  );
}
