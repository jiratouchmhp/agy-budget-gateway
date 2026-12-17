import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelCandidateTestCheck,
  ModelCandidateTestResponse,
  ModelCatalogEntry,
  ModelDeploymentBackend,
  ModelEgressBoundary,
  ModelLifecycleStatus,
  ModelLiveTestResponse,
  ModelOnboardingReadinessResponse,
  ModelProvider,
  ModelTier,
  ModelWireProtocol,
  ProviderCredential,
  UserRole,
} from '@agy/shared';
import { computeCostBreakdown } from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cloud,
  Edit3,
  Globe,
  KeyRound,
  Lock,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  deleteModel,
  getHierarchy,
  getModelOnboardingReadiness,
  getModels,
  getProviderCredentials,
  promoteModelLifecycle,
  syncModelToGateway,
  testCandidateModel,
  testModelLive,
  updateModel,
} from '../api/client';
import {
  ModelOnboardingWizard,
  type ModelWizardTeamOption,
} from '../components/models/ModelOnboardingWizard';
import { ProviderCredentialsTab } from '../components/models/ProviderCredentialsTab';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { ModelVendorIcon } from '../components/icons/BrandIcons';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import {
  BudgetDecisionTag,
  ModelArmorVerdictTag,
  StatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatLatency,
  formatModelRate,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
  pluralize,
} from '../utils/format';

type ProviderFilter = 'all' | ModelProvider;
type ModelsSubTab = 'catalog' | 'credentials';

const DEFAULT_TEST_PROMPT = 'Reply with OK and your model name in one short sentence.';

const BASE_PROVIDER_FILTERS: ModelProvider[] = ['google', 'anthropic', 'openai', 'xai'];
const EXTRA_PROVIDER_ORDER: ModelProvider[] = [
  'meta',
  'mistral',
  'deepseek',
  'azure_openai',
  'custom_openai',
];

interface ModelsPageProps {
  userRole?: UserRole | null;
}

function resolveEgressBoundary(m: ModelCatalogEntry): ModelEgressBoundary {
  if (m.egressBoundary) return m.egressBoundary;
  if (
    m.deploymentBackend === 'external_provider_key' ||
    m.deploymentBackend === 'openai_compatible_custom'
  ) {
    return 'external_egress';
  }
  return 'in_perimeter_gcp';
}

function resolveLifecycleStatus(m: ModelCatalogEntry): ModelLifecycleStatus {
  return m.lifecycleStatus ?? 'active';
}

function resolveWireProtocol(m: ModelCatalogEntry): ModelWireProtocol {
  if (m.wireProtocol) return m.wireProtocol;
  if (m.provider === 'google') return 'genai';
  if (m.provider === 'anthropic') return 'anthropic';
  return 'openai';
}

function resolveDeploymentBackend(m: ModelCatalogEntry): ModelDeploymentBackend {
  return m.deploymentBackend ?? 'vertex_model_garden_maas';
}

function formatWireProtocolLabel(protocol: ModelWireProtocol | undefined): string {
  switch (protocol) {
    case 'genai':
      return 'GenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'openai':
      return 'OpenAI';
    default:
      return 'GenAI';
  }
}

function formatBackendLabel(model: ModelCatalogEntry): string {
  const backend = resolveDeploymentBackend(model);
  switch (backend) {
    case 'vertex_model_garden_maas':
      return 'Vertex AI Model Garden';
    case 'vertex_dedicated_endpoint':
      return 'Vertex AI Dedicated Endpoint';
    case 'external_provider_key':
      return `External Provider · ${formatProviderLabel(model.provider)}`;
    case 'openai_compatible_custom':
      return 'Custom OpenAI-Compatible';
  }
}

function renderCheckIcon(status: ModelCandidateTestCheck['status']) {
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

export function ModelsPage({ userRole = null }: ModelsPageProps) {
  const canManageModels = !userRole || userRole === 'org_admin';
  const canViewReadiness = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canViewCredentials = !userRole || userRole === 'org_admin';

  const { pushToast } = useToast();
  const [activeSubTab, setActiveSubTab] = useState<ModelsSubTab>('catalog');
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState<boolean>(true);
  const [wizardTeams, setWizardTeams] = useState<ModelWizardTeamOption[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');

  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [syncingModelId, setSyncingModelId] = useState<string | null>(null);
  const [syncingAllDrift, setSyncingAllDrift] = useState(false);
  const [promotingModelId, setPromotingModelId] = useState<string | null>(null);
  const [showReadinessDetails, setShowReadinessDetails] = useState(false);

  // Guided Model Onboarding Wizard modal state
  const [wizardOpen, setWizardOpen] = useState(false);

  // Focused Edit Pricing & Lifecycle drawer state (existing models only)
  const [editingModel, setEditingModel] = useState<ModelCatalogEntry | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [tier, setTier] = useState<ModelTier>('frontier');
  const [enabled, setEnabled] = useState(true);
  const [inputUsd, setInputUsd] = useState('2.00');
  const [outputUsd, setOutputUsd] = useState('10.00');
  const [cachedUsd, setCachedUsd] = useState('0.10');
  const [thinkingUsd, setThinkingUsd] = useState('10.00');
  const [longThreshold, setLongThreshold] = useState('1000000');
  const [longMultiplier, setLongMultiplier] = useState('1.0');
  const [downgradeTarget, setDowngradeTarget] = useState('gemini-4-hydrogen');
  const [markDeprecated, setMarkDeprecated] = useState(false);
  const [deprecationNotice, setDeprecationNotice] = useState('');
  const [replacementModelId, setReplacementModelId] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Draft Pre-Flight Promotion drawer state
  const [promoteDraftTarget, setPromoteDraftTarget] = useState<ModelCatalogEntry | null>(null);
  const [promoteNextStage, setPromoteNextStage] = useState<'active' | 'pilot'>('active');
  const [promotePilotTeamIds, setPromotePilotTeamIds] = useState<string[]>([]);
  const [promoteComplianceAck, setPromoteComplianceAck] = useState(false);
  const [promoteTesting, setPromoteTesting] = useState(false);
  const [promoteTestResult, setPromoteTestResult] = useState<ModelCandidateTestResponse | null>(
    null,
  );
  const [promoteTestError, setPromoteTestError] = useState<string | null>(null);
  const [promotingDraft, setPromotingDraft] = useState(false);

  // Live Model Test drawer state
  const [testingModel, setTestingModel] = useState<ModelCatalogEntry | null>(null);
  const [testPrompt, setTestPrompt] = useState(DEFAULT_TEST_PROMPT);
  const [testMaxTokens, setTestMaxTokens] = useState('1024');
  const [runningTest, setRunningTest] = useState(false);
  const [testResult, setTestResult] = useState<ModelLiveTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  // Safe Delete Confirmation state
  const [deleteTarget, setDeleteTarget] = useState<ModelCatalogEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Force-disable downgrade target conflict banner
  const [forceDisableConflict, setForceDisableConflict] = useState<{
    model: ModelCatalogEntry;
    message: string;
  } | null>(null);

  const loadCatalogWorkspace = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
      } else {
        setRefreshing(true);
      }
      setError(null);
      try {
        const [modelsList, readinessRes, credRes, hierarchyRes] = await Promise.all([
          getModels(),
          canViewReadiness ? getModelOnboardingReadiness().catch(() => null) : Promise.resolve(null),
          canViewCredentials ? getProviderCredentials().catch(() => null) : Promise.resolve(null),
          canManageModels
            ? getHierarchy({ includeUsers: false }).catch(() => null)
            : Promise.resolve(null),
        ]);

        setModels(modelsList);
        if (readinessRes) {
          setReadiness(readinessRes);
          setAllowManagedVaultApiKeys(readinessRes.allowManagedVaultApiKeys);
        }
        if (credRes) {
          setCredentials(credRes.credentials);
          setAllowManagedVaultApiKeys(credRes.allowManagedVaultApiKeys);
        }
        if (hierarchyRes) {
          const flatTeams: ModelWizardTeamOption[] = [];
          for (const org of hierarchyRes.organizations) {
            for (const bu of org.businessUnits) {
              for (const team of bu.teams) {
                flatTeams.push({
                  teamId: team.teamId,
                  name: team.name,
                  buId: bu.buId,
                  buName: bu.name,
                  active: team.active,
                });
              }
            }
          }
          setWizardTeams(flatTeams);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load model catalog');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [canManageModels, canViewCredentials, canViewReadiness],
  );

  useEffect(() => {
    void loadCatalogWorkspace(false);
  }, [loadCatalogWorkspace]);

  const externalCredentials = useMemo(
    () => credentials.filter((c) => c.storageMode !== 'gcp_adc_keyless'),
    [credentials],
  );

  const availableProviderFilters = useMemo<ProviderFilter[]>(() => {
    const present = new Set<ModelProvider>(models.map((m) => m.provider));
    const extras = EXTRA_PROVIDER_ORDER.filter((p) => present.has(p));
    for (const p of present) {
      if (!BASE_PROVIDER_FILTERS.includes(p) && !extras.includes(p)) {
        extras.push(p);
      }
    }
    return ['all', ...BASE_PROVIDER_FILTERS, ...extras];
  }, [models]);

  useEffect(() => {
    if (providerFilter !== 'all' && !availableProviderFilters.includes(providerFilter)) {
      setProviderFilter('all');
    }
  }, [providerFilter, availableProviderFilters]);

  const filteredModels = useMemo(() => {
    if (providerFilter === 'all') return models;
    return models.filter((m) => m.provider === providerFilter);
  }, [models, providerFilter]);

  const driftedActiveModels = useMemo(
    () =>
      models.filter(
        (m) =>
          m.enabled &&
          m.routeSyncStatus === 'drift_missing_in_gateway',
      ),
    [models],
  );

  const activeRoutedCount = useMemo(
    () =>
      models.filter(
        (m) =>
          m.enabled &&
          (m.servedByGateway === true ||
            m.routeSyncStatus === 'synced' ||
            m.routeSyncStatus === 'config_yaml' ||
            m.routeSyncStatus === 'offline' ||
            m.servedByGateway === undefined),
      ).length,
    [models],
  );

  const inPerimeterVertexCount = useMemo(
    () => models.filter((m) => resolveEgressBoundary(m) === 'in_perimeter_gcp').length,
    [models],
  );

  const externalKeyModelCount = useMemo(
    () => models.filter((m) => resolveEgressBoundary(m) === 'external_egress').length,
    [models],
  );

  function openEditDrawer(m: ModelCatalogEntry) {
    if (!canManageModels) return;
    const lifecycle = resolveLifecycleStatus(m);
    setEditingModel(m);
    setDisplayName(m.displayName);
    setTier(m.tier);
    setEnabled(m.enabled);
    setInputUsd(String(m.inputUsdPer1m));
    setOutputUsd(String(m.outputUsdPer1m));
    setCachedUsd(String(m.cachedInputUsdPer1m));
    setThinkingUsd(String(m.thinkingOutputUsdPer1m));
    setLongThreshold(String(m.longContextThreshold));
    setLongMultiplier(String(m.longContextMultiplier));
    setDowngradeTarget(m.downgradeTargetModelId ?? '');
    setMarkDeprecated(lifecycle === 'deprecated');
    setDeprecationNotice(m.deprecationNotice ?? '');
    setReplacementModelId(m.replacementModelId ?? '');
    setFormError(null);
  }

  async function executeLiveProbe(
    model: ModelCatalogEntry,
    promptOverride?: string,
    maxTokensOverride?: number,
  ) {
    setRunningTest(true);
    setTestError(null);
    try {
      const res = await testModelLive(model.modelId, {
        prompt: (promptOverride ?? testPrompt).trim() || DEFAULT_TEST_PROMPT,
        maxOutputTokens: Math.max(
          16,
          Math.min(8192, Math.round(maxTokensOverride ?? (Number(testMaxTokens) || 1024))),
        ),
      });
      setTestResult(res);
      if (!res.ok) {
        pushToast({
          variant: 'warning',
          title: `Live probe returned HTTP ${res.httpStatus}`,
          description: res.error ?? `Model ${model.modelId} did not return a 200 response.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Live model test failed';
      setTestError(msg);
      pushToast({
        variant: 'error',
        title: 'Model probe failed',
        description: msg,
      });
    } finally {
      setRunningTest(false);
    }
  }

  function openLiveTestDrawer(m: ModelCatalogEntry) {
    setTestingModel(m);
    setTestPrompt(DEFAULT_TEST_PROMPT);
    setTestMaxTokens('1024');
    setTestResult(null);
    setTestError(null);
    void executeLiveProbe(m, DEFAULT_TEST_PROMPT, 1024);
  }

  async function handleToggleEnabled(m: ModelCatalogEntry, force = false) {
    if (!canManageModels) return;
    setBusyModelId(m.modelId);
    setForceDisableConflict(null);
    try {
      await updateModel(m.modelId, { enabled: !m.enabled }, force ? { force: true } : undefined);
      pushToast({
        variant: 'success',
        title: `${m.displayName} ${!m.enabled ? 'enabled' : 'disabled'}`,
        description:
          'Synced live to Gateway Redis (agy:model:*) and regenerated MDM admin_settings.json.',
      });
      await loadCatalogWorkspace(true);
    } catch (err) {
      if (
        !force &&
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === 'DOWNGRADE_TARGET_IN_USE'
      ) {
        setForceDisableConflict({ model: m, message: err.message });
      } else {
        pushToast({
          variant: 'error',
          title: 'Toggle failed',
          description: err instanceof Error ? err.message : 'Unable to update model',
        });
      }
    } finally {
      setBusyModelId(null);
    }
  }

  async function handleSyncRoute(m: ModelCatalogEntry) {
    if (!canManageModels) return;
    setSyncingModelId(m.modelId);
    try {
      await syncModelToGateway(m.modelId);
      pushToast({
        variant: 'success',
        title: `Synced route for ${m.displayName}`,
        description: `Registered '${m.modelId}' live in LiteLLM OSS Gateway (store_model_in_db) and Redis.`,
      });
      await loadCatalogWorkspace(true);
    } catch (err) {
      const isVaultKeyNeeded =
        err instanceof ApiError && err.code === 'API_KEY_REQUIRED_FOR_SYNC';
      pushToast({
        variant: isVaultKeyNeeded ? 'warning' : 'error',
        title: isVaultKeyNeeded ? 'Credential key required to re-register' : 'Route sync failed',
        description: isVaultKeyNeeded
          ? 'Encrypted Vault keys are never stored in Control Plane DB. Rotate or re-bind the credential under Provider Credentials.'
          : err instanceof Error
            ? err.message
            : 'Unable to sync model route to LiteLLM Gateway',
      });
    } finally {
      setSyncingModelId(null);
    }
  }

  async function handleSyncAllDrifted() {
    if (!canManageModels || driftedActiveModels.length === 0) return;
    setSyncingAllDrift(true);
    let syncedCount = 0;
    let failedCount = 0;
    let firstFailure: string | null = null;
    for (const model of driftedActiveModels) {
      try {
        await syncModelToGateway(model.modelId);
        syncedCount += 1;
      } catch (err) {
        failedCount += 1;
        if (!firstFailure) {
          firstFailure = err instanceof Error ? err.message : `Failed to sync ${model.modelId}`;
        }
      }
    }
    setSyncingAllDrift(false);
    if (failedCount === 0) {
      pushToast({
        variant: 'success',
        title: `Synced ${pluralize(syncedCount, 'drifted route')}`,
        description: 'All drifted models are now registered live in LiteLLM OSS Gateway.',
      });
    } else {
      pushToast({
        variant: 'warning',
        title: `Synced ${syncedCount}, ${failedCount} failed`,
        description: firstFailure ?? 'Some drifted routes require credential re-binding.',
      });
    }
    await loadCatalogWorkspace(true);
  }

  const runDraftPreFlight = useCallback(async (model: ModelCatalogEntry) => {
    setPromoteTesting(true);
    setPromoteTestError(null);
    setPromoteTestResult(null);
    try {
      const res = await testCandidateModel({
        modelId: model.modelId,
        displayName: model.displayName,
        provider: model.provider,
        tier: model.tier,
        deploymentBackend: resolveDeploymentBackend(model),
        wireProtocol: resolveWireProtocol(model),
        upstreamModelId: model.upstreamModelId ?? null,
        vertexProject: model.vertexProject ?? null,
        vertexLocation: model.vertexLocation ?? null,
        vertexEndpointId: model.vertexEndpointId ?? null,
        apiBase: model.apiBase ?? null,
        credentialId: model.credentialId ?? null,
        inputUsdPer1m: model.inputUsdPer1m,
        outputUsdPer1m: model.outputUsdPer1m,
        cachedInputUsdPer1m: model.cachedInputUsdPer1m,
        thinkingOutputUsdPer1m: model.thinkingOutputUsdPer1m,
        longContextThreshold: model.longContextThreshold,
        longContextMultiplier: model.longContextMultiplier,
        probePrompt: DEFAULT_TEST_PROMPT,
      });
      setPromoteTestResult(res);
    } catch (err) {
      setPromoteTestError(
        err instanceof Error ? err.message : 'Pre-flight check failed for draft model',
      );
    } finally {
      setPromoteTesting(false);
    }
  }, []);

  async function handlePromoteModel(m: ModelCatalogEntry) {
    if (!canManageModels) return;
    const lifecycle = resolveLifecycleStatus(m);

    // Draft models require a fresh Pre-Flight Verification token before promotion
    if (lifecycle === 'draft') {
      setPromoteDraftTarget(m);
      setPromoteNextStage('active');
      setPromotePilotTeamIds(
        m.pilotTeamIds && m.pilotTeamIds.length > 0
          ? m.pilotTeamIds
          : wizardTeams.length > 0
            ? [wizardTeams[0].teamId]
            : [],
      );
      setPromoteComplianceAck(Boolean(m.complianceApprovedAt));
      void runDraftPreFlight(m);
      return;
    }

    // Pilot models can promote straight to Org-Wide GA
    setPromotingModelId(m.modelId);
    try {
      await promoteModelLifecycle(m.modelId, { lifecycleStatus: 'active' });
      pushToast({
        variant: 'success',
        title: `Promoted ${m.displayName} to GA`,
        description:
          'Model is now active org-wide (pilot team restriction cleared) and synced to Gateway Redis.',
      });
      await loadCatalogWorkspace(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Promotion failed',
        description: err instanceof Error ? err.message : 'Unable to promote model lifecycle',
      });
    } finally {
      setPromotingModelId(null);
    }
  }

  async function handleConfirmDraftPromotion() {
    if (!promoteDraftTarget || !promoteTestResult?.verificationToken) return;
    const needsComplianceAck =
      resolveEgressBoundary(promoteDraftTarget) === 'external_egress' &&
      !promoteDraftTarget.complianceApprovedAt;
    if (needsComplianceAck && !promoteComplianceAck) return;
    if (promoteNextStage === 'pilot' && promotePilotTeamIds.length === 0) return;

    setPromotingDraft(true);
    try {
      await promoteModelLifecycle(promoteDraftTarget.modelId, {
        lifecycleStatus: promoteNextStage,
        verificationToken: promoteTestResult.verificationToken,
        ...(promoteNextStage === 'pilot' ? { pilotTeamIds: promotePilotTeamIds } : {}),
        ...(needsComplianceAck ? { complianceAcknowledged: true } : {}),
      });
      pushToast({
        variant: 'success',
        title:
          promoteNextStage === 'active'
            ? `Promoted ${promoteDraftTarget.displayName} to GA`
            : `Promoted ${promoteDraftTarget.displayName} to Pilot`,
        description:
          'Pre-flight verification passed; model registered live in LiteLLM Gateway and Redis.',
      });
      setPromoteDraftTarget(null);
      setPromoteTestResult(null);
      await loadCatalogWorkspace(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Draft promotion failed',
        description: err instanceof Error ? err.message : 'Unable to promote draft model',
      });
    } finally {
      setPromotingDraft(false);
    }
  }

  async function handleConfirmDelete() {
    if (!canManageModels || !deleteTarget) return;
    setDeleting(true);
    try {
      await deleteModel(deleteTarget.modelId);
      pushToast({
        variant: 'info',
        title: `Deleted ${deleteTarget.displayName}`,
        description: `Removed '${deleteTarget.modelId}' from Control Plane catalog and Gateway Redis.`,
      });
      setDeleteTarget(null);
      await loadCatalogWorkspace(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete model',
      });
    } finally {
      setDeleting(false);
    }
  }

  async function handleSaveEditModel(e: React.FormEvent) {
    e.preventDefault();
    if (!editingModel) return;
    setFormError(null);
    setSaving(true);
    try {
      const currentLifecycle = resolveLifecycleStatus(editingModel);
      const nextLifecycle: ModelLifecycleStatus =
        currentLifecycle === 'draft' || currentLifecycle === 'pilot'
          ? markDeprecated
            ? 'deprecated'
            : currentLifecycle
          : markDeprecated
            ? 'deprecated'
            : 'active';

      await updateModel(editingModel.modelId, {
        displayName: displayName.trim(),
        tier,
        enabled: currentLifecycle === 'draft' && !markDeprecated ? editingModel.enabled : enabled,
        inputUsdPer1m: Number(inputUsd),
        outputUsdPer1m: Number(outputUsd),
        cachedInputUsdPer1m: Number(cachedUsd),
        thinkingOutputUsdPer1m: Number(thinkingUsd),
        longContextThreshold: Math.round(Number(longThreshold) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
        downgradeTargetModelId: downgradeTarget.trim() || null,
        lifecycleStatus: nextLifecycle,
        deprecationNotice: markDeprecated ? deprecationNotice.trim() || null : null,
        replacementModelId: markDeprecated ? replacementModelId.trim() || null : null,
      });

      pushToast({
        variant: 'success',
        title: `Updated ${displayName.trim() || editingModel.displayName}`,
        description: 'Pricing, downgrade target, and lifecycle metadata synced live to Gateway Redis.',
      });
      setEditingModel(null);
      await loadCatalogWorkspace(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to update model');
    } finally {
      setSaving(false);
    }
  }

  const sampleCost = useMemo(() => {
    return computeCostBreakdown({
      modelId: editingModel?.modelId || 'preview',
      inputTokens: 100_000,
      cachedTokens: 50_000,
      outputTokens: 4_000,
      thinkingTokens: 0,
      pricingEntry: {
        inputUsdPer1m: Number(inputUsd) || 0,
        outputUsdPer1m: Number(outputUsd) || 0,
        cachedInputUsdPer1m: Number(cachedUsd) || 0,
        thinkingOutputUsdPer1m: Number(thinkingUsd) || 0,
        longContextThreshold: Number(longThreshold) || 1_000_000,
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
      },
    });
  }, [editingModel?.modelId, inputUsd, outputUsd, cachedUsd, thinkingUsd, longThreshold, longMultiplier]);

  if (loading && models.length === 0) return <LoadingLedger rows={7} />;
  if (error && models.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadCatalogWorkspace(false)} />;
  }

  // Derive Column 3 Gateway Router & Pre-Flight readiness status
  const failingOrWarnCheck = readiness?.checks.find(
    (c) => c.status === 'fail' || c.status === 'warn',
  );
  const routerReadinessState: 'drift' | 'ready' | 'degraded' =
    driftedActiveModels.length > 0
      ? 'drift'
      : readiness && readiness.overallStatus !== 'completed'
        ? 'degraded'
        : 'ready';

  const draftPreFlightCompleted = Boolean(
    promoteTestResult &&
      promoteTestResult.preFlightStatus === 'completed' &&
      Boolean(promoteTestResult.verificationToken),
  );
  const draftNeedsComplianceAck = Boolean(
    promoteDraftTarget &&
      resolveEgressBoundary(promoteDraftTarget) === 'external_egress' &&
      !promoteDraftTarget.complianceApprovedAt,
  );
  const canConfirmDraftPromote = Boolean(
    draftPreFlightCompleted &&
      !promoteTesting &&
      !promotingDraft &&
      (!draftNeedsComplianceAck || promoteComplianceAck) &&
      (promoteNextStage !== 'pilot' || promotePilotTeamIds.length > 0),
  );

  return (
    <div className="space-y-5" data-testid="models-page">
      {/* Executive Readiness & Model Catalog Status Strip (3 calm columns) */}
      <section
        aria-label="Model catalog and readiness summary"
        data-testid="models-executive-readiness-strip"
        className="ledger-surface grid grid-cols-1 divide-y divide-line md:grid-cols-3 md:divide-x md:divide-y-0"
      >
        {/* Column 1: Model Catalog & Egress Split */}
        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Model Catalog &amp; Egress Split
            </span>
            <StatusTag
              label={externalKeyModelCount > 0 ? 'HYBRID EGRESS' : 'IN-PERIMETER GCP'}
              tone={externalKeyModelCount > 0 ? 'cobalt' : 'healthy'}
              mono
            />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink">
              {activeRoutedCount}
            </span>
            <span className="font-mono-tabular text-xs text-muted">
              active routed / {models.length} catalog
            </span>
          </div>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-mid">
            <span className="inline-flex items-center gap-1">
              <Cloud className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
              <strong className="font-mono-tabular font-medium text-ink">
                {inPerimeterVertexCount}
              </strong>{' '}
              In-Perimeter Vertex
            </span>
            <span className="text-border-strong">·</span>
            <span className="inline-flex items-center gap-1">
              <Globe
                className={cn(
                  'h-3.5 w-3.5',
                  externalKeyModelCount > 0 ? 'text-status-alert' : 'text-muted',
                )}
                strokeWidth={1.75}
              />
              <strong className="font-mono-tabular font-medium text-ink">
                {externalKeyModelCount}
              </strong>{' '}
              External Key
            </span>
          </p>
        </div>

        {/* Column 2: Provider Credential Vault */}
        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Provider Credential Vault
            </span>
            <StatusTag
              label={allowManagedVaultApiKeys ? 'SM + VAULT' : 'SECRET MANAGER ONLY'}
              tone={allowManagedVaultApiKeys ? 'cobalt' : 'healthy'}
              mono
            />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />
            <span className="text-sm font-semibold text-ink">GCP ADC (Keyless)</span>
            <span className="text-border-strong">·</span>
            <span className="font-mono-tabular text-xs font-medium text-mid">
              {canViewCredentials
                ? pluralize(externalCredentials.length, 'external credential')
                : 'Org Admin vault'}
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px] text-muted">
            <span className="truncate">
              Zero plaintext keys in Control Plane DB
            </span>
            {activeSubTab === 'catalog' ? (
              <button
                type="button"
                id="btn-quick-switch-credentials"
                data-testid="btn-quick-switch-credentials"
                onClick={() => setActiveSubTab('credentials')}
                className="inline-flex shrink-0 items-center gap-1 font-medium text-plot hover:text-blue-5"
              >
                Provider Credentials
                <ArrowRight className="h-3 w-3" strokeWidth={2} />
              </button>
            ) : (
              <span className="font-mono-tabular text-[11px] font-medium text-plot">
                Viewing vault
              </span>
            )}
          </div>
        </div>

        {/* Column 3: Gateway Router & Pre-Flight Status */}
        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
              Gateway Router &amp; Pre-Flight Status
            </span>
            {routerReadinessState === 'drift' ? (
              <StatusTag label="DRIFT DETECTED" tone="alert" mono />
            ) : routerReadinessState === 'degraded' ? (
              <StatusTag
                label={readiness?.overallStatus === 'blocked' ? 'DEGRADED · BLOCKED' : 'DEGRADED'}
                tone={readiness?.overallStatus === 'blocked' ? 'blocked' : 'alert'}
                mono
              />
            ) : (
              <StatusTag label="READY" tone="healthy" mono />
            )}
          </div>

          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {routerReadinessState === 'drift' ? (
                <AlertTriangle className="h-4 w-4 shrink-0 text-status-alert" strokeWidth={1.75} />
              ) : routerReadinessState === 'degraded' ? (
                <ShieldAlert className="h-4 w-4 shrink-0 text-status-alert" strokeWidth={1.75} />
              ) : (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} />
              )}
              <span className="truncate text-sm font-semibold text-ink">
                {routerReadinessState === 'drift'
                  ? `${pluralize(driftedActiveModels.length, 'route')} missing in Gateway`
                  : routerReadinessState === 'degraded'
                    ? failingOrWarnCheck?.label ?? 'Pre-flight check degraded'
                    : readiness?.gatewayStoreModelInDb
                      ? 'Dynamic DB Routing Ready'
                      : 'Synced live to Gateway Redis'}
              </span>
            </div>

            {routerReadinessState === 'drift' && canManageModels ? (
              <button
                type="button"
                id="btn-sync-all-drifted"
                data-testid="btn-sync-all-drifted"
                disabled={syncingAllDrift}
                onClick={() => void handleSyncAllDrifted()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-status-alert-border bg-status-alert-bg/60 px-2 py-0.5 text-[11px] font-semibold text-status-alert transition-colors hover:bg-status-alert-bg disabled:opacity-50"
              >
                <RefreshCw
                  className={cn('h-3 w-3', syncingAllDrift && 'animate-spin')}
                  strokeWidth={2}
                />
                {syncingAllDrift ? 'Syncing…' : 'Sync Drift'}
              </button>
            ) : null}
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px] text-muted">
            <span className="truncate">
              {routerReadinessState === 'drift'
                ? 'Use Sync Route on drifted rows (or Sync Drift above) to re-register without redeploy.'
                : routerReadinessState === 'degraded'
                  ? failingOrWarnCheck?.detail ??
                    'One or more gateway or ADC readiness checks reported a warning.'
                  : readiness
                    ? `Model Armor: ${readiness.activeModelArmorMode} · Redis agy:model:* (15s TTL)`
                    : 'Pricing, toggles & 90% fallbacks propagate via agy:model:* (15s TTL)'}
            </span>
            {readiness && readiness.checks.length > 0 ? (
              <button
                type="button"
                id="btn-toggle-readiness-checks"
                data-testid="btn-toggle-readiness-checks"
                aria-expanded={showReadinessDetails}
                aria-controls="models-readiness-checks-panel"
                onClick={() => setShowReadinessDetails((prev) => !prev)}
                className="inline-flex shrink-0 items-center gap-1 font-medium text-plot hover:text-blue-5"
              >
                <span>
                  {showReadinessDetails
                    ? 'Hide checks'
                    : `View ${pluralize(readiness.checks.length, 'check')}`}
                </span>
                <ChevronDown
                  className={cn(
                    'h-3 w-3 transition-transform',
                    showReadinessDetails && 'rotate-180',
                  )}
                  strokeWidth={2}
                />
              </button>
            ) : null}
          </div>
        </div>
      </section>

      {/* Expandable 5-Check Live Prerequisite Readiness Strip */}
      {showReadinessDetails && readiness && readiness.checks.length > 0 ? (
        <section
          id="models-readiness-checks-panel"
          data-testid="models-readiness-checks-panel"
          aria-label="Live prerequisite readiness checks"
          className="ledger-surface p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold tracking-[0.06em] text-muted uppercase">
                Live Prerequisite Readiness
              </span>
              <StatusTag
                label={`${readiness.checks.filter((c) => c.status === 'pass').length}/${readiness.checks.length} PASSED`}
                tone={
                  readiness.overallStatus === 'blocked'
                    ? 'blocked'
                    : readiness.overallStatus === 'degraded'
                      ? 'alert'
                      : 'healthy'
                }
                mono
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="Re-check prerequisite readiness"
                disabled={refreshing}
                onClick={() => void loadCatalogWorkspace(true)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
              >
                <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} strokeWidth={1.75} />
                Re-check
              </button>
              <button
                type="button"
                aria-label="Hide prerequisite readiness checks"
                onClick={() => setShowReadinessDetails(false)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
              >
                Hide
              </button>
            </div>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {readiness.checks.map((chk) => (
              <div
                key={chk.id}
                data-testid={`models-readiness-check-${chk.id}`}
                title={chk.remediation ? `${chk.detail} — ${chk.remediation}` : chk.detail}
                className={cn(
                  'rounded-lg border px-3 py-2.5 text-xs',
                  chk.status === 'fail'
                    ? 'border-status-blocked-border bg-status-blocked-bg/35'
                    : chk.status === 'warn'
                      ? 'border-status-alert-border bg-status-alert-bg/35'
                      : 'border-line bg-paper/75',
                )}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="flex min-w-0 items-start gap-1.5">
                    {renderCheckIcon(chk.status)}
                    <span className="truncate font-semibold text-ink">{chk.label}</span>
                  </div>
                  {typeof chk.latencyMs === 'number' ? (
                    <span className="shrink-0 font-mono-tabular text-[10.5px] text-muted">
                      {formatLatency(chk.latencyMs)}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-mid">
                  {chk.detail}
                </p>
                {chk.remediation && chk.status !== 'pass' ? (
                  <p className="mt-1 line-clamp-2 text-[10.5px] font-medium text-status-alert">
                    {chk.remediation}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Clean 2-Tab Sub-Switcher: Model Catalog | Provider Credentials */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Models workspace views"
          className="inline-flex max-w-full flex-nowrap overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well/80 p-0.5 text-[12.5px]"
        >
          <button
            type="button"
            id="models-subtab-catalog"
            data-testid="models-subtab-catalog"
            role="tab"
            aria-selected={activeSubTab === 'catalog'}
            onClick={() => setActiveSubTab('catalog')}
            className={cn(
              'inline-flex items-center gap-2 rounded-md px-3 py-1.5 font-medium transition-colors',
              activeSubTab === 'catalog'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                : 'text-mid hover:text-ink',
            )}
          >
            <span>Model Catalog</span>
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold',
                activeSubTab === 'catalog' ? 'bg-well text-ink' : 'bg-card/70 text-muted',
              )}
            >
              {models.length}
            </span>
          </button>

          <button
            type="button"
            id="models-subtab-credentials"
            data-testid="models-subtab-credentials"
            role="tab"
            aria-selected={activeSubTab === 'credentials'}
            onClick={() => setActiveSubTab('credentials')}
            className={cn(
              'inline-flex items-center gap-2 rounded-md px-3 py-1.5 font-medium transition-colors',
              activeSubTab === 'credentials'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                : 'text-mid hover:text-ink',
            )}
          >
            <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>Provider Credentials</span>
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold',
                activeSubTab === 'credentials' ? 'bg-well text-ink' : 'bg-card/70 text-muted',
              )}
            >
              {canViewCredentials ? externalCredentials.length : '—'}
            </span>
          </button>
        </div>

        {activeSubTab === 'catalog' ? (
          <div className="flex items-center gap-2">
            {!canManageModels ? (
              <span data-testid="models-readonly-notice">
                <StatusTag label="Read-only · Org Admin required to edit" tone="neutral" />
              </span>
            ) : null}
            <button
              type="button"
              id="models-refresh-btn"
              onClick={() => void loadCatalogWorkspace(true)}
              disabled={refreshing}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
              Refresh
            </button>
            {canManageModels ? (
              <button
                type="button"
                id="btn-onboard-model"
                data-testid="btn-onboard-model"
                onClick={() => setWizardOpen(true)}
                className="ledger-btn-primary"
              >
                <Plus className="h-3.5 w-3.5" />
                Onboard Model
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* TAB 2: PROVIDER CREDENTIALS */}
      {activeSubTab === 'credentials' ? (
        canViewCredentials ? (
          <ProviderCredentialsTab
            canManageCredentials={canManageModels}
            credentials={credentials}
            allowManagedVaultApiKeys={allowManagedVaultApiKeys}
            gcpProjectId={readiness?.defaultGcpProjectId ?? null}
            onCredentialsChanged={() => loadCatalogWorkspace(true)}
          />
        ) : (
          <section
            data-testid="credentials-restricted-notice"
            className="ledger-surface flex items-start gap-3 p-5 text-xs"
          >
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} />
            <div>
              <p className="font-semibold text-ink">Org Admin role required</p>
              <p className="mt-1 leading-relaxed text-mid">
                Provider Credential Vault metadata, GCP Secret Manager references (
                <code className="font-mono-tabular">agy-ext-*</code>), and key rotations are
                restricted to Organization Administrators.
              </p>
            </div>
          </section>
        )
      ) : (
        /* TAB 1: MODEL CATALOG */
        <div className="space-y-4">
          {/* Dynamic Provider Filter Bar */}
          <div className="flex items-center justify-between gap-3">
            <div
              role="group"
              aria-label="Filter by provider"
              className="inline-flex max-w-full flex-nowrap items-center overflow-x-auto whitespace-nowrap no-scrollbar rounded-lg border border-line bg-well/70 p-0.5"
            >
              {availableProviderFilters.map((p) => (
                <button
                  key={p}
                  type="button"
                  id={`models-filter-${p}`}
                  aria-pressed={providerFilter === p}
                  onClick={() => setProviderFilter(p)}
                  className={cn(
                    'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    providerFilter === p
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {p === 'all' ? `All Providers (${models.length})` : formatProviderLabel(p)}
                </button>
              ))}
            </div>
          </div>

          {/* Downgrade Target Conflict Guard Banner */}
          {forceDisableConflict ? (
            <section
              role="alertdialog"
              aria-label="Downgrade target in use"
              data-testid="downgrade-target-conflict-banner"
              className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-status-alert-border bg-status-alert-bg/60 p-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" />
                <div className="text-xs">
                  <p className="font-semibold text-status-alert">
                    {forceDisableConflict.model.displayName} is an active 90% auto-downgrade target
                  </p>
                  <p className="mt-0.5 text-mid">{forceDisableConflict.message}</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setForceDisableConflict(null)}
                  className="ledger-btn-secondary text-xs"
                >
                  Keep Enabled
                </button>
                <button
                  type="button"
                  disabled={busyModelId === forceDisableConflict.model.modelId}
                  onClick={() => void handleToggleEnabled(forceDisableConflict.model, true)}
                  className="ledger-btn-danger text-xs"
                >
                  Force Disable Anyway
                </button>
              </div>
            </section>
          ) : null}

          {/* Inline Safe Delete Confirmation Banner */}
          {deleteTarget ? (
            <section
              role="alertdialog"
              aria-label="Confirm model deletion"
              data-testid="delete-model-confirm-banner"
              className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-status-blocked-border bg-status-blocked-bg/55 p-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked" />
                <div className="text-xs">
                  <p className="font-semibold text-status-blocked">
                    Delete {deleteTarget.displayName} (
                    <code className="font-mono-tabular">{deleteTarget.modelId}</code>)?
                  </p>
                  <p className="mt-0.5 text-mid">
                    Removes this endpoint from the Control Plane catalog, unregisters its LiteLLM DB
                    route (if dynamically managed), deletes its live Gateway Redis hash, and
                    excludes it from generated MDM configurations.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  id="btn-cancel-delete-model"
                  disabled={deleting}
                  onClick={() => setDeleteTarget(null)}
                  className="ledger-btn-secondary text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  id="btn-confirm-delete-model"
                  data-testid="btn-confirm-delete-model"
                  disabled={deleting}
                  onClick={() => void handleConfirmDelete()}
                  className="ledger-btn-danger text-xs"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {deleting ? 'Deleting…' : 'Confirm Delete'}
                </button>
              </div>
            </section>
          ) : null}

          {/* Pricing & Routing Ledger Table */}
          <section className="ledger-surface overflow-hidden">
            {filteredModels.length === 0 ? (
              <EmptyState
                title="No models for selected provider"
                description="Onboard a Vertex AI Model Garden endpoint or external provider model, or switch the provider filter."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] border-collapse text-left text-xs">
                  <thead>
                    <tr>
                      <th className="ledger-th px-3">Model &amp; Routing Status</th>
                      <th className="ledger-th px-3">Provider / Boundary</th>
                      <th className="ledger-th px-3 text-center">Enabled</th>
                      <th
                        className="ledger-th px-3 text-right"
                        title="Input / Output (and Cached) USD per 1M tokens"
                      >
                        Pricing (/1M)
                      </th>
                      <th className="ledger-th px-3 text-right">Long Ctx</th>
                      <th className="ledger-th px-3">90% Downgrade</th>
                      {canManageModels ? (
                        <th className="ledger-th px-3 text-right">Actions</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filteredModels.map((m) => {
                      const lifecycle = resolveLifecycleStatus(m);
                      const egress = resolveEgressBoundary(m);
                      const isRouted =
                        m.routeSyncStatus === 'synced' ||
                        m.routeSyncStatus === 'config_yaml' ||
                        m.servedByGateway === true;
                      const isMissingInGateway =
                        lifecycle !== 'draft' &&
                        (m.routeSyncStatus === 'drift_missing_in_gateway' ||
                          m.servedByGateway === false);
                      const needsRouteSync =
                        m.enabled &&
                        lifecycle !== 'draft' &&
                        !isRouted &&
                        m.routeSyncStatus !== 'synced' &&
                        m.routeSyncStatus !== 'config_yaml' &&
                        (isMissingInGateway || m.routeSyncStatus === 'draft_not_routed');
                      const isTrueDrift = m.enabled && isMissingInGateway;
                      const canPromote =
                        canManageModels && (lifecycle === 'draft' || lifecycle === 'pilot');

                      return (
                        <tr
                          key={m.modelId}
                          data-testid={`model-row-${m.modelId}`}
                          className={cn(
                            'transition-colors hover:bg-surface-hover',
                            !m.enabled && 'opacity-70',
                          )}
                        >
                          <td className="px-3 py-3">
                            <div className="flex items-start gap-2">
                              <div className="mt-0.5 shrink-0">
                                <ModelVendorIcon
                                  modelId={m.modelId}
                                  provider={m.provider}
                                  size={15}
                                  withChip
                                />
                              </div>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p className="font-semibold text-ink">{m.displayName}</p>

                                  {/* Lifecycle Status Tag */}
                                  {lifecycle === 'pilot' ? (
                                    <span
                                      title={
                                        m.pilotTeamIds && m.pilotTeamIds.length > 0
                                          ? `Pilot restricted to ${pluralize(m.pilotTeamIds.length, 'team')}`
                                          : 'Pilot rollout stage'
                                      }
                                    >
                                      <StatusTag label="PILOT" tone="cobalt" mono />
                                    </span>
                                  ) : lifecycle === 'draft' ? (
                                    <StatusTag label="DRAFT" tone="neutral" mono />
                                  ) : lifecycle === 'deprecated' ? (
                                    <span
                                      title={
                                        m.deprecationNotice ||
                                        (m.replacementModelId
                                          ? `Replacement: ${m.replacementModelId}`
                                          : 'Deprecated model')
                                      }
                                    >
                                      <StatusTag label="DEPRECATED" tone="alert" mono />
                                    </span>
                                  ) : null}

                                  {/* Routing Sync Status Tag */}
                                  {lifecycle !== 'draft' && !m.enabled ? (
                                    <span title="Model is disabled in the catalog and not routed to developers.">
                                      <StatusTag label="Disabled" tone="neutral" />
                                    </span>
                                  ) : isRouted ? (
                                    <span
                                      title={
                                        m.routeSyncStatus === 'synced'
                                          ? 'Registered live in LiteLLM DB (store_model_in_db)'
                                          : 'Served via baseline LiteLLM config.yaml'
                                      }
                                    >
                                      <StatusTag label="ROUTED" tone="healthy" mono />
                                    </span>
                                  ) : isTrueDrift ? (
                                    <span
                                      title="Enabled in Control Plane, but missing from live LiteLLM /v1/models. Click Sync Route to re-register without redeploying."
                                    >
                                      <StatusTag label="DRIFT — SYNC" tone="alert" mono />
                                    </span>
                                  ) : needsRouteSync ? (
                                    <span title="Enabled model not yet synced to LiteLLM /v1/models. Click Sync Route to publish dynamically.">
                                      <StatusTag label="PENDING SYNC" tone="alert" mono />
                                    </span>
                                  ) : null}

                                  {/* 1-Click Sync Route Button ONLY for enabled models not yet synced */}
                                  {canManageModels && needsRouteSync ? (
                                    <button
                                      type="button"
                                      id={`sync-model-${m.modelId}`}
                                      data-testid={`sync-model-${m.modelId}`}
                                      aria-label={`Sync route for ${m.displayName}`}
                                      disabled={syncingModelId === m.modelId}
                                      onClick={() => void handleSyncRoute(m)}
                                      className="inline-flex items-center gap-1 rounded-md border border-status-alert-border bg-status-alert-bg/60 px-1.5 py-0.5 text-[10.5px] font-semibold text-status-alert transition-colors hover:bg-status-alert-bg disabled:opacity-50"
                                    >
                                      <RefreshCw
                                        className={cn(
                                          'h-2.5 w-2.5',
                                          syncingModelId === m.modelId && 'animate-spin',
                                        )}
                                        strokeWidth={2}
                                      />
                                      {syncingModelId === m.modelId ? 'Syncing…' : 'Sync Route'}
                                    </button>
                                  ) : null}
                                </div>

                                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-tabular text-[11px] text-muted">
                                  <span>{m.modelId}</span>
                                  {m.deprecationNotice ? (
                                    <span className="truncate text-status-alert">
                                      · {m.deprecationNotice}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="px-3 py-3 whitespace-nowrap">
                            <div className="space-y-1">
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium text-ink">
                                  {formatProviderLabel(m.provider)}
                                </span>
                                <span className="text-border-strong">·</span>
                                <span className="text-muted">{formatTierLabel(m.tier)}</span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {egress === 'external_egress' ? (
                                  <span
                                    title="External provider API key — inference traffic exits GCP VPC perimeter"
                                    className="inline-flex items-center gap-1 rounded border border-status-alert-border bg-status-alert-bg/45 px-1.5 py-0.5 text-[10.5px] font-medium text-status-alert"
                                  >
                                    <KeyRound className="h-2.5 w-2.5" strokeWidth={2} />
                                    External Key
                                  </span>
                                ) : (
                                  <span
                                    title="In-perimeter GCP Vertex AI keyless ADC authentication"
                                    className="inline-flex items-center gap-1 rounded border border-line bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-mid"
                                  >
                                    <Cloud className="h-2.5 w-2.5 text-positive" strokeWidth={2} />
                                    Vertex ADC
                                  </span>
                                )}
                                <span className="font-mono-tabular text-[10.5px] text-muted">
                                  {formatWireProtocolLabel(m.wireProtocol)}
                                </span>
                              </div>
                            </div>
                          </td>

                          <td className="px-3 py-3 text-center">
                            {canManageModels ? (
                              <button
                                type="button"
                                id={`toggle-model-${m.modelId}`}
                                data-testid={`toggle-model-${m.modelId}`}
                                role="switch"
                                aria-checked={m.enabled}
                                aria-label={`Enable or disable ${m.displayName}`}
                                disabled={busyModelId === m.modelId || lifecycle === 'draft'}
                                title={
                                  lifecycle === 'draft'
                                    ? 'Draft models require Pre-Flight Verification via Promote to GA before enabling'
                                    : `${m.enabled ? 'Disable' : 'Enable'} ${m.displayName}`
                                }
                                onClick={() => void handleToggleEnabled(m)}
                                className={cn(
                                  'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-45',
                                  m.enabled
                                    ? 'border-plot bg-plot'
                                    : 'border-border-strong bg-well',
                                )}
                              >
                                <span
                                  className={cn(
                                    'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                                    m.enabled ? 'translate-x-4.5' : 'translate-x-0.5',
                                  )}
                                />
                              </button>
                            ) : (
                              <StatusTag
                                label={m.enabled ? 'Enabled' : 'Disabled'}
                                tone={m.enabled ? 'healthy' : 'neutral'}
                              />
                            )}
                          </td>

                          <td
                            className="px-3 py-3 text-right whitespace-nowrap"
                            title={`Input ${formatModelRate(m.inputUsdPer1m)} / Output ${formatModelRate(m.outputUsdPer1m)} / Cached ${formatModelRate(m.cachedInputUsdPer1m)} per 1M tokens`}
                          >
                            <div className="font-mono-tabular text-xs font-semibold text-ink">
                              {formatModelRate(m.inputUsdPer1m)}{' '}
                              <span className="font-normal text-muted">/</span>{' '}
                              {formatModelRate(m.outputUsdPer1m)}
                            </div>
                            <div className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                              Cache{' '}
                              <span className="font-medium text-positive">
                                {formatModelRate(m.cachedInputUsdPer1m)}
                              </span>
                            </div>
                          </td>
                          <td className="px-3 py-3 text-right font-mono-tabular text-[11.5px] text-mid whitespace-nowrap">
                            {m.longContextMultiplier > 1
                              ? `>${Math.round(m.longContextThreshold / 1000)}K ×${m.longContextMultiplier.toFixed(1)}`
                              : m.longContextThreshold >= 1_000_000
                                ? '1M · 1.0×'
                                : '1.0×'}
                          </td>
                          <td className="px-3 py-3 font-mono-tabular text-[11.5px] whitespace-nowrap">
                            {m.downgradeTargetModelId ? (
                              <span
                                title={m.downgradeTargetModelId}
                                className="inline-flex max-w-[155px] items-center gap-1 text-status-downgraded"
                              >
                                <ArrowRight className="h-3 w-3 shrink-0" />
                                <span className="truncate">{m.downgradeTargetModelId}</span>
                              </span>
                            ) : (
                              <span className="text-muted">Economy floor</span>
                            )}
                          </td>

                          {canManageModels ? (
                            <td className="px-3 py-3 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1">
                                {canPromote ? (
                                  <button
                                    type="button"
                                    id={`promote-model-${m.modelId}`}
                                    data-testid={`promote-model-${m.modelId}`}
                                    aria-label={`Promote ${m.displayName} to GA`}
                                    disabled={promotingModelId === m.modelId}
                                    onClick={() => void handlePromoteModel(m)}
                                    className="ledger-btn-secondary h-7 border-accent-border bg-accent-subtle/50 px-2 py-0 text-[11px] text-plot hover:bg-accent-subtle"
                                  >
                                    <ShieldCheck className="h-3 w-3" strokeWidth={1.75} />
                                    {promotingModelId === m.modelId
                                      ? 'Promoting…'
                                      : 'Promote to GA'}
                                  </button>
                                ) : null}

                                <button
                                  type="button"
                                  id={`test-model-${m.modelId}`}
                                  data-testid={`test-model-${m.modelId}`}
                                  aria-label={`Test ${m.displayName} live`}
                                  disabled={!m.enabled}
                                  title={
                                    m.enabled
                                      ? `Run live gateway probe for ${m.displayName} (${formatWireProtocolLabel(m.wireProtocol)})`
                                      : 'Enable model to run a live probe'
                                  }
                                  onClick={() => openLiveTestDrawer(m)}
                                  className="ledger-btn-secondary h-7 px-2 py-0 text-[11px] text-plot"
                                >
                                  <Play className="h-3 w-3" />
                                  Test Live
                                </button>

                                <button
                                  type="button"
                                  id={`edit-model-${m.modelId}`}
                                  data-testid={`edit-model-${m.modelId}`}
                                  aria-label={`Edit ${m.displayName}`}
                                  title={`Edit ${m.displayName}`}
                                  onClick={() => openEditDrawer(m)}
                                  className="ledger-btn-secondary h-7 px-2 py-0 text-[11px]"
                                >
                                  <Edit3 className="h-3 w-3" />
                                  Edit
                                </button>

                                <button
                                  type="button"
                                  id={`delete-model-${m.modelId}`}
                                  data-testid={`delete-model-${m.modelId}`}
                                  aria-label={`Delete ${m.displayName}`}
                                  title={`Delete ${m.displayName}`}
                                  onClick={() => setDeleteTarget(m)}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-card text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Guided Enterprise Model Onboarding Wizard */}
      <ModelOnboardingWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        existingModels={models}
        teams={wizardTeams}
        onCreated={async () => {
          setWizardOpen(false);
          await loadCatalogWorkspace(true);
        }}
      />

      {/* Draft Model Pre-Flight Verification & Promotion Drawer */}
      <SlideOverDrawer
        open={promoteDraftTarget !== null}
        onClose={() => {
          if (!promotingDraft) {
            setPromoteDraftTarget(null);
            setPromoteTestResult(null);
            setPromoteTestError(null);
          }
        }}
        title={
          promoteDraftTarget
            ? `Verify & Promote — ${promoteDraftTarget.displayName}`
            : 'Verify & Promote Model'
        }
        subtitle="Draft models must pass live Pre-Flight Verification before routing live traffic."
        widthClass="max-w-xl"
        testId="model-promote-draft-drawer"
        footer={
          <>
            <button
              type="button"
              disabled={promotingDraft}
              onClick={() => {
                setPromoteDraftTarget(null);
                setPromoteTestResult(null);
                setPromoteTestError(null);
              }}
              className="ledger-btn-secondary"
            >
              Cancel
            </button>
            <button
              type="button"
              id="btn-confirm-promote-draft"
              data-testid="btn-confirm-promote-draft"
              disabled={!canConfirmDraftPromote}
              onClick={() => void handleConfirmDraftPromotion()}
              className="ledger-btn-primary"
            >
              <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
              {promotingDraft
                ? 'Promoting…'
                : promoteNextStage === 'active'
                  ? 'Promote to GA'
                  : 'Promote to Pilot'}
            </button>
          </>
        }
      >
        {promoteDraftTarget ? (
          <div className="space-y-5">
            {/* Target Stage Selector */}
            <div className="space-y-2">
              <span className="ledger-label">Target Rollout Stage</span>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setPromoteNextStage('active')}
                  className={cn(
                    'rounded-lg border p-3 text-left transition-colors',
                    promoteNextStage === 'active'
                      ? 'border-plot bg-accent-subtle/60'
                      : 'border-line bg-card hover:bg-surface-hover',
                  )}
                >
                  <p className="text-xs font-semibold text-ink">Active (Org-Wide GA)</p>
                  <p className="mt-0.5 text-[11px] text-mid">
                    Enable for all org scopes and register live in LiteLLM Gateway.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setPromoteNextStage('pilot')}
                  className={cn(
                    'rounded-lg border p-3 text-left transition-colors',
                    promoteNextStage === 'pilot'
                      ? 'border-plot bg-accent-subtle/60'
                      : 'border-line bg-card hover:bg-surface-hover',
                  )}
                >
                  <p className="text-xs font-semibold text-ink">Pilot (Selected Teams)</p>
                  <p className="mt-0.5 text-[11px] text-mid">
                    Scope access to specific pilot team allowlists before org-wide GA.
                  </p>
                </button>
              </div>
            </div>

            {promoteNextStage === 'pilot' ? (
              <div className="space-y-2 rounded-lg border border-line bg-paper p-3.5">
                <span className="ledger-label">Pilot Teams</span>
                {wizardTeams.length === 0 ? (
                  <p className="text-xs text-muted">No teams available in hierarchy.</p>
                ) : (
                  <div className="max-h-40 space-y-1.5 overflow-y-auto">
                    {wizardTeams.map((t) => {
                      const checked = promotePilotTeamIds.includes(t.teamId);
                      return (
                        <label
                          key={t.teamId}
                          className="flex cursor-pointer items-center gap-2 rounded-md border border-line bg-card px-2.5 py-1.5 text-xs"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setPromotePilotTeamIds((prev) =>
                                e.target.checked
                                  ? Array.from(new Set([...prev, t.teamId]))
                                  : prev.filter((id) => id !== t.teamId),
                              );
                            }}
                            className="h-3.5 w-3.5 accent-plot"
                          />
                          <span className="font-medium text-ink">{t.name}</span>
                          {t.buName ? (
                            <span className="text-[11px] text-muted">({t.buName})</span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {/* Pre-Flight Verification Check Output */}
            <div className="space-y-3 rounded-lg border border-line bg-paper p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-ink">
                    Mandatory Pre-Flight Verification
                  </span>
                  {promoteTestResult ? (
                    <StatusTag
                      label={
                        draftPreFlightCompleted
                          ? 'COMPLETED'
                          : promoteTestResult.preFlightStatus.toUpperCase()
                      }
                      tone={draftPreFlightCompleted ? 'healthy' : 'blocked'}
                      mono
                    />
                  ) : null}
                </div>
                <button
                  type="button"
                  disabled={promoteTesting}
                  onClick={() => void runDraftPreFlight(promoteDraftTarget)}
                  className="ledger-btn-secondary h-7 px-2.5 text-[11px]"
                >
                  <RefreshCw className={cn('h-3 w-3', promoteTesting && 'animate-spin')} />
                  {promoteTesting ? 'Checking…' : 'Re-run Check'}
                </button>
              </div>

              {promoteTesting ? (
                <div className="flex items-center gap-2 py-2 text-xs text-mid">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-plot" />
                  Running credential, schema, and live completion probe for{' '}
                  <code className="font-mono-tabular text-ink">{promoteDraftTarget.modelId}</code>…
                </div>
              ) : promoteTestError ? (
                <div className="rounded-md border border-status-blocked-border bg-status-blocked-bg/60 p-3 text-xs text-status-blocked">
                  {promoteTestError}
                </div>
              ) : promoteTestResult ? (
                <div className="divide-y divide-line rounded-lg border border-line bg-card">
                  {promoteTestResult.checks.map((chk) => (
                    <div key={chk.id} className="flex items-start gap-2.5 p-3 text-xs">
                      {renderCheckIcon(chk.status)}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-ink">{chk.label}</span>
                          {typeof chk.latencyMs === 'number' ? (
                            <span className="font-mono-tabular text-[11px] text-muted">
                              {formatLatency(chk.latencyMs)}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-mid">{chk.detail}</p>
                        {chk.remediation ? (
                          <p className="mt-1 text-[11px] font-medium text-status-alert">
                            Remediation: {chk.remediation}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {draftNeedsComplianceAck ? (
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-status-alert-border bg-status-alert-bg/45 p-3.5 text-xs">
                <input
                  type="checkbox"
                  checked={promoteComplianceAck}
                  onChange={(e) => setPromoteComplianceAck(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-plot"
                />
                <span className="leading-relaxed text-mid">
                  <strong className="font-semibold text-ink">
                    External Egress Compliance Acknowledgement:
                  </strong>{' '}
                  Confirm prompts leave the GCP VPC perimeter and spend reconciles via gateway
                  estimates (<code className="font-mono-tabular">gateway_estimated_only</code>).
                </span>
              </label>
            ) : null}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Live Model Probe Drawer (Multi-Protocol) */}
      <SlideOverDrawer
        open={testingModel !== null}
        onClose={() => setTestingModel(null)}
        title={testingModel ? `Live Model Probe — ${testingModel.displayName}` : 'Live Model Probe'}
        subtitle={
          testingModel
            ? `POST /api/v1/models/${testingModel.modelId}/test · ${formatBackendLabel(testingModel)} (${formatWireProtocolLabel(testingModel.wireProtocol)})`
            : undefined
        }
        widthClass="max-w-xl"
        testId="model-live-test-drawer"
        footer={
          <>
            <button
              type="button"
              onClick={() => setTestingModel(null)}
              className="ledger-btn-secondary"
            >
              Close
            </button>
            <button
              type="button"
              id="btn-rerun-model-test"
              data-testid="btn-rerun-model-test"
              disabled={runningTest || !testingModel}
              onClick={() => {
                if (testingModel) {
                  void executeLiveProbe(testingModel, testPrompt, Number(testMaxTokens) || 1024);
                }
              }}
              className="ledger-btn-primary"
            >
              <Play className="h-3.5 w-3.5" />
              {runningTest ? 'Probing Gateway…' : 'Run Probe Again'}
            </button>
          </>
        }
      >
        {testingModel ? (
          <div className="space-y-5">
            {/* Editable Probe Inputs */}
            <div className="space-y-3 rounded-lg border border-line bg-paper p-4">
              <div>
                <label htmlFor="model-test-prompt" className="ledger-label">
                  Probe Prompt
                </label>
                <textarea
                  id="model-test-prompt"
                  rows={2}
                  value={testPrompt}
                  onChange={(e) => setTestPrompt(e.target.value)}
                  className="ledger-input resize-y font-mono-tabular text-xs"
                />
              </div>
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="model-test-max-tokens" className="ledger-label">
                    Max Output Tokens
                  </label>
                  <input
                    id="model-test-max-tokens"
                    type="number"
                    min="16"
                    max="8192"
                    value={testMaxTokens}
                    onChange={(e) => setTestMaxTokens(e.target.value)}
                    className="ledger-input font-mono-tabular"
                  />
                </div>
                <div className="pt-5 text-xs text-muted">
                  Catalog rates:{' '}
                  <span className="font-mono-tabular font-medium text-ink">
                    {formatModelRate(testingModel.inputUsdPer1m)} in /{' '}
                    {formatModelRate(testingModel.outputUsdPer1m)} out
                  </span>
                </div>
              </div>
            </div>

            {/* Probe Status & Output */}
            {runningTest ? (
              <div
                data-testid="model-test-loading"
                className="space-y-3 rounded-lg border border-line bg-card p-5 text-xs"
              >
                <div className="flex items-center gap-2.5 text-ink">
                  <RefreshCw className="h-4 w-4 animate-spin text-plot" />
                  <span className="font-semibold">
                    Executing live probe for {testingModel.modelId}…
                  </span>
                </div>
                <p className="text-muted">
                  Minting 5-minute virtual key, invoking LiteLLM Gateway →{' '}
                  {formatBackendLabel(testingModel)} (
                  {formatWireProtocolLabel(testingModel.wireProtocol)}), enforcing 5-scope Redis
                  budgets &amp; Model Armor SDP, and revoking ephemeral key on completion.
                </p>
              </div>
            ) : testError ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 p-4 text-xs text-status-blocked"
              >
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{testError}</span>
              </div>
            ) : testResult ? (
              <div className="space-y-4" data-testid="model-test-result">
                {/* Execution Mode + Decision Header */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusTag
                      label={
                        testResult.executionMode === 'live_gateway'
                          ? `LIVE GATEWAY · ${formatWireProtocolLabel(testingModel.wireProtocol).toUpperCase()}`
                          : 'LOCAL DEV'
                      }
                      tone={testResult.executionMode === 'live_gateway' ? 'healthy' : 'alert'}
                      mono
                    />
                    <StatusTag
                      label={`HTTP ${testResult.httpStatus}`}
                      tone={testResult.ok ? 'healthy' : 'blocked'}
                      mono
                    />
                    <BudgetDecisionTag
                      decision={testResult.budgetAction}
                      httpStatus={testResult.httpStatus}
                    />
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Shield className="h-3.5 w-3.5 text-muted" />
                    <ModelArmorVerdictTag verdict={testResult.modelArmorVerdict} />
                  </div>
                </div>

                {/* Metrics 4-Up Grid */}
                <div className="grid grid-cols-2 divide-y divide-line overflow-hidden rounded-lg border border-line bg-card sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      Served Model
                    </span>
                    <p className="mt-1 truncate font-mono-tabular text-xs font-semibold text-ink">
                      {testResult.servedModel}
                    </p>
                    {testResult.servedModel !== testResult.requestedModel ? (
                      <span className="font-mono-tabular text-[10px] text-status-downgraded">
                        from {testResult.requestedModel}
                      </span>
                    ) : null}
                  </div>
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      Latency
                    </span>
                    <p className="mt-1 flex items-center gap-1 font-mono-tabular text-xs font-semibold text-ink">
                      <Clock className="h-3 w-3 text-plot" />
                      {formatLatency(testResult.latencyMs)}
                    </p>
                  </div>
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      Tokens
                    </span>
                    <p className="mt-1 font-mono-tabular text-xs font-semibold text-ink">
                      {formatTokens(testResult.usage.inputTokens)} in /{' '}
                      {formatTokens(testResult.usage.outputTokens)} out
                    </p>
                    {testResult.usage.cachedInputTokens > 0 ||
                    testResult.usage.thinkingTokens > 0 ? (
                      <span className="font-mono-tabular text-[10px] text-muted">
                        {testResult.usage.cachedInputTokens > 0
                          ? `${formatTokens(testResult.usage.cachedInputTokens)} cache `
                          : ''}
                        {testResult.usage.thinkingTokens > 0
                          ? `${formatTokens(testResult.usage.thinkingTokens)} think`
                          : ''}
                      </span>
                    ) : null}
                  </div>
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-muted uppercase">
                      Settled Cost
                    </span>
                    <p className="mt-1 font-mono-tabular text-xs font-semibold text-ink">
                      {formatCurrency(testResult.usage.estimatedUsd, 4)}
                    </p>
                    <span className="font-mono-tabular text-[10px] text-muted">
                      {testResult.usage.costMicroUsd.toLocaleString()} µUSD
                    </span>
                  </div>
                </div>

                {/* Detected Model Armor Findings if any */}
                {testResult.detectedFindings.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-status-alert-border bg-status-alert-bg/50 px-3.5 py-2 text-xs">
                    <span className="font-semibold text-status-alert">SDP Findings:</span>
                    {testResult.detectedFindings.map((f) => (
                      <StatusTag key={f} label={f} tone="alert" mono />
                    ))}
                  </div>
                ) : null}

                {/* Dynamic Protocol / Backend Response Output */}
                <div>
                  <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
                    {testResult.ok
                      ? `${formatBackendLabel(testingModel)} (${formatWireProtocolLabel(testingModel.wireProtocol)}) Response Output`
                      : 'Gateway Error Response'}
                  </p>
                  {testResult.ok ? (
                    <div
                      data-testid="model-test-response-text"
                      className="max-h-60 overflow-y-auto rounded-lg border border-line bg-paper p-3.5 font-mono-tabular text-xs leading-relaxed text-ink whitespace-pre-wrap"
                    >
                      {testResult.responseText || '(Empty response body)'}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/60 p-3.5 text-xs leading-relaxed text-status-blocked">
                      {testResult.error || testResult.responseText || 'Upstream request failed'}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Focused Edit Pricing & Lifecycle Slide-Over Drawer (Existing Models Only) */}
      <SlideOverDrawer
        open={editingModel !== null}
        onClose={() => setEditingModel(null)}
        title={
          editingModel
            ? `Edit Pricing & Lifecycle — ${editingModel.displayName}`
            : 'Edit Pricing & Lifecycle'
        }
        subtitle="Rates are stored in USD per 1M tokens and synced immediately to Gateway Redis."
        testId="model-editor-drawer"
        footer={
          <>
            <button
              type="button"
              id="model-editor-cancel"
              onClick={() => setEditingModel(null)}
              className="ledger-btn-secondary"
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="model-editor-form"
              id="model-editor-save"
              data-testid="model-editor-save"
              className="ledger-btn-primary"
              disabled={saving}
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving…' : 'Save Pricing & Lifecycle'}
            </button>
          </>
        }
      >
        {editingModel ? (
          <form id="model-editor-form" onSubmit={handleSaveEditModel} className="space-y-4">
            {formError ? (
              <div
                role="alert"
                className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
              >
                {formError}
              </div>
            ) : null}

            {/* Immutable Routing Context */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3.5 py-2.5 text-xs">
              <div className="min-w-0">
                <span className="font-mono-tabular font-semibold text-ink">
                  {editingModel.modelId}
                </span>
                <span className="mx-1.5 text-border-strong">·</span>
                <span className="text-mid">{formatBackendLabel(editingModel)}</span>
              </div>
              <StatusTag
                label={resolveLifecycleStatus(editingModel).toUpperCase()}
                tone={
                  resolveLifecycleStatus(editingModel) === 'active'
                    ? 'healthy'
                    : resolveLifecycleStatus(editingModel) === 'pilot'
                      ? 'cobalt'
                      : resolveLifecycleStatus(editingModel) === 'deprecated'
                        ? 'alert'
                        : 'neutral'
                }
                mono
              />
            </div>

            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="model-name-input" className="ledger-label">
                  Display Name
                </label>
                <input
                  id="model-name-input"
                  data-testid="model-name-input"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="ledger-input"
                />
              </div>

              <div>
                <label htmlFor="model-tier-select" className="ledger-label">
                  Routing Tier
                </label>
                <select
                  id="model-tier-select"
                  value={tier}
                  onChange={(e) => setTier(e.target.value as ModelTier)}
                  className="ledger-input"
                >
                  <option value="flash_lite">Flash-Lite</option>
                  <option value="flash">Flash</option>
                  <option value="pro">Pro</option>
                  <option value="frontier">Frontier</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 items-start gap-4 border-t border-line pt-4 sm:grid-cols-2">
              <div>
                <label htmlFor="model-input-usd" className="ledger-label">
                  Input USD / 1M
                </label>
                <input
                  id="model-input-usd"
                  data-testid="model-input-usd"
                  type="number"
                  step="0.001"
                  min="0"
                  required
                  value={inputUsd}
                  onChange={(e) => setInputUsd(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="model-output-usd" className="ledger-label">
                  Output USD / 1M
                </label>
                <input
                  id="model-output-usd"
                  data-testid="model-output-usd"
                  type="number"
                  step="0.001"
                  min="0"
                  required
                  value={outputUsd}
                  onChange={(e) => setOutputUsd(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="model-cached-usd" className="ledger-label">
                  Cached Input USD / 1M
                </label>
                <input
                  id="model-cached-usd"
                  type="number"
                  step="0.001"
                  min="0"
                  required
                  value={cachedUsd}
                  onChange={(e) => setCachedUsd(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Supports sub-cent precision (e.g. 0.075).</p>
              </div>
              <div>
                <label htmlFor="model-thinking-usd" className="ledger-label">
                  Thinking Output USD / 1M
                </label>
                <input
                  id="model-thinking-usd"
                  type="number"
                  step="0.001"
                  min="0"
                  required
                  value={thinkingUsd}
                  onChange={(e) => setThinkingUsd(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="model-lc-threshold" className="ledger-label">
                  Long Context Threshold
                </label>
                <input
                  id="model-lc-threshold"
                  type="number"
                  step="10000"
                  min="0"
                  value={longThreshold}
                  onChange={(e) => setLongThreshold(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="model-lc-mult" className="ledger-label">
                  Long Context Multiplier
                </label>
                <input
                  id="model-lc-mult"
                  type="number"
                  step="0.1"
                  min="1"
                  value={longMultiplier}
                  onChange={(e) => setLongMultiplier(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            <div>
              <label htmlFor="model-downgrade-target" className="ledger-label">
                90% Downgrade Target Model
              </label>
              <select
                id="model-downgrade-target"
                value={downgradeTarget}
                onChange={(e) => setDowngradeTarget(e.target.value)}
                className="ledger-input font-mono-tabular"
              >
                <option value="">None (Economy floor model)</option>
                {models
                  .filter((item) => item.modelId !== editingModel.modelId)
                  .map((item) => (
                    <option key={item.modelId} value={item.modelId}>
                      {item.modelId} ({item.displayName})
                    </option>
                  ))}
              </select>
            </div>

            {/* Lifecycle & Deprecation Notice */}
            <div className="space-y-3 border-t border-line pt-4">
              {resolveLifecycleStatus(editingModel) !== 'draft' ? (
                <label className="flex items-center gap-2.5 text-xs font-medium text-ink">
                  <input
                    id="model-enabled-checkbox"
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="h-4 w-4 accent-plot"
                  />
                  Publish model to Gateway Redis &amp; Antigravity MDM catalog
                </label>
              ) : (
                <p className="text-[11.5px] text-mid">
                  This model is in <strong className="text-ink">Draft</strong> state. Use{' '}
                  <strong className="text-ink">Promote to GA</strong> in the catalog table to run
                  Pre-Flight Verification and enable live routing.
                </p>
              )}

              <label className="flex items-center gap-2.5 text-xs font-medium text-ink">
                <input
                  id="model-deprecated-checkbox"
                  data-testid="model-deprecated-checkbox"
                  type="checkbox"
                  checked={markDeprecated}
                  onChange={(e) => setMarkDeprecated(e.target.checked)}
                  className="h-4 w-4 accent-plot"
                />
                Mark model as deprecated (surface migration notice)
              </label>

              {markDeprecated ? (
                <div className="space-y-3 rounded-lg border border-status-alert-border bg-status-alert-bg/35 p-3.5">
                  <div>
                    <label htmlFor="model-deprecation-notice" className="ledger-label">
                      Deprecation Notice
                    </label>
                    <input
                      id="model-deprecation-notice"
                      data-testid="model-deprecation-notice"
                      type="text"
                      maxLength={300}
                      placeholder="e.g. Retiring 2027-03-01; migrate workloads to gemini-4-neon"
                      value={deprecationNotice}
                      onChange={(e) => setDeprecationNotice(e.target.value)}
                      className="ledger-input text-xs"
                    />
                  </div>
                  <div>
                    <label htmlFor="model-replacement-select" className="ledger-label">
                      Recommended Replacement Model (Optional)
                    </label>
                    <select
                      id="model-replacement-select"
                      value={replacementModelId}
                      onChange={(e) => setReplacementModelId(e.target.value)}
                      className="ledger-input font-mono-tabular text-xs"
                    >
                      <option value="">None specified</option>
                      {models
                        .filter((item) => item.modelId !== editingModel.modelId && item.enabled)
                        .map((item) => (
                          <option key={item.modelId} value={item.modelId}>
                            {item.modelId} ({item.displayName})
                          </option>
                        ))}
                    </select>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Live Sample Cost Estimator */}
            <div className="rounded-lg border border-line bg-paper p-3.5 text-xs">
              <p className="font-semibold text-ink">Live Pricing Verification</p>
              <p className="mt-0.5 text-[11px] text-muted">
                100K input (50% cached) + 4K output tokens:
              </p>
              <div className="mt-2 flex items-center justify-between font-mono-tabular">
                <span className="text-mid">Estimated Charge</span>
                <span className="font-semibold text-ink">
                  {formatCurrency(sampleCost.costUsd, 4)} ({sampleCost.costMicroUsd.toLocaleString()}{' '}
                  µUSD)
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between font-mono-tabular">
                <span className="text-mid">Prompt Cache Savings</span>
                <span className="font-semibold text-positive">
                  {formatCurrency(sampleCost.cacheSavingsUsd, 4)}
                </span>
              </div>
            </div>
          </form>
        ) : null}
      </SlideOverDrawer>
    </div>
  );
}
