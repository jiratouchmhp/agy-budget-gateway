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
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Clock,
  Cloud,
  Edit3,
  KeyRound,
  Lock,
  MinusCircle,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  ShieldCheck,
  Trash2,
  X,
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
import { ErrorBanner, LoadingLedger } from '../components/PageState';
import { ModelVendorIcon } from '../components/icons/BrandIcons';
import {
  PrelineEmptyState,
  SignalStrengthBars,
  type SignalStrengthLevel,
} from '../components/preline/PrelinePrimitives';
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
export type ModelsExternalSubTab = 'catalog' | 'vault';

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
  initialSubTab?: ModelsExternalSubTab;
  onSubTabChange?: (tab: ModelsExternalSubTab) => void;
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

export function ModelsPage({
  userRole = null,
  initialSubTab,
  onSubTabChange,
}: ModelsPageProps) {
  const canManageModels = !userRole || userRole === 'org_admin';
  const canViewReadiness = !userRole || userRole === 'org_admin' || userRole === 'bu_admin';
  const canViewCredentials = !userRole || userRole === 'org_admin';

  const { pushToast } = useToast();
  const [activeSubTab, setActiveSubTab] = useState<ModelsSubTab>(() =>
    initialSubTab === 'vault' ? 'credentials' : 'catalog',
  );

  useEffect(() => {
    if (!initialSubTab) return;
    setActiveSubTab(initialSubTab === 'vault' ? 'credentials' : 'catalog');
  }, [initialSubTab]);

  const selectSubTab = useCallback(
    (next: ModelsSubTab) => {
      setActiveSubTab(next);
      onSubTabChange?.(next === 'credentials' ? 'vault' : 'catalog');
    },
    [onSubTabChange],
  );
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [credentials, setCredentials] = useState<ProviderCredential[]>([]);
  const [allowManagedVaultApiKeys, setAllowManagedVaultApiKeys] = useState<boolean>(true);
  const [wizardTeams, setWizardTeams] = useState<ModelWizardTeamOption[]>([]);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [syncingModelId, setSyncingModelId] = useState<string | null>(null);
  const [syncingAllDrift, setSyncingAllDrift] = useState(false);
  const [promotingModelId, setPromotingModelId] = useState<string | null>(null);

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
  const [fallbackModelIds, setFallbackModelIds] = useState<string[]>([]);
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
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter !== 'all' && m.provider !== providerFilter) return false;
      if (!q) return true;
      return (
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        formatProviderLabel(m.provider).toLowerCase().includes(q) ||
        (m.upstreamModelId ?? '').toLowerCase().includes(q) ||
        (m.downgradeTargetModelId ?? '').toLowerCase().includes(q)
      );
    });
  }, [models, providerFilter, searchQuery]);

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
    setFallbackModelIds(
      Array.isArray(m.fallbackModelIds)
        ? m.fallbackModelIds.filter((id) => id !== m.modelId)
        : [],
    );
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
        fallbackModelIds: fallbackModelIds.length > 0 ? fallbackModelIds : null,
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

  // Derive Gateway Router & Pre-Flight readiness status
  const routerReadinessState: 'drift' | 'ready' | 'degraded' =
    driftedActiveModels.length > 0
      ? 'drift'
      : readiness && readiness.overallStatus !== 'completed'
        ? 'degraded'
        : 'ready';

  const passedReadinessCount = readiness
    ? readiness.checks.filter((c) => c.status === 'pass').length
    : 0;

  const egressSegments: Array<{
    id: string;
    label: string;
    count: number;
    pct: number;
    colorClass: string;
    signalLevel: SignalStrengthLevel;
  }> = [
    {
      id: 'in-perimeter',
      label: 'In-Perimeter Vertex',
      count: inPerimeterVertexCount,
      pct: models.length > 0 ? Math.round((inPerimeterVertexCount / models.length) * 100) : 100,
      colorClass: 'bg-plot',
      signalLevel: 'healthy',
    },
    {
      id: 'external-key',
      label: 'External Key',
      count: externalKeyModelCount,
      pct: models.length > 0 ? Math.round((externalKeyModelCount / models.length) * 100) : 0,
      colorClass: 'bg-amber-500 dark:bg-amber-400',
      signalLevel: externalKeyModelCount > 0 ? 'medium' : 'info',
    },
  ];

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
      {/* Preline CMS Underline Sub-Tabs + Primary CTA */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line">
        <div
          role="tablist"
          aria-label="Models workspace views"
          className="-mb-px flex max-w-full flex-nowrap items-center gap-5 overflow-x-auto whitespace-nowrap no-scrollbar text-[13px]"
        >
          <button
            type="button"
            id="models-subtab-catalog"
            data-testid="models-subtab-catalog"
            role="tab"
            aria-selected={activeSubTab === 'catalog'}
            onClick={() => selectSubTab('catalog')}
            className={cn(
              'inline-flex shrink-0 items-center gap-2 border-b-2 pb-2.5 pt-1 font-medium transition-colors focus:outline-none focus-visible:text-plot',
              activeSubTab === 'catalog'
                ? 'border-plot font-semibold text-plot'
                : 'border-transparent text-muted hover:border-line-strong hover:text-ink',
            )}
          >
            <span>Model Catalog</span>
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold leading-none',
                activeSubTab === 'catalog'
                  ? 'bg-accent-subtle text-plot'
                  : 'bg-well text-muted',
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
            onClick={() => selectSubTab('credentials')}
            className={cn(
              'inline-flex shrink-0 items-center gap-2 border-b-2 pb-2.5 pt-1 font-medium transition-colors focus:outline-none focus-visible:text-plot',
              activeSubTab === 'credentials'
                ? 'border-plot font-semibold text-plot'
                : 'border-transparent text-muted hover:border-line-strong hover:text-ink',
            )}
          >
            <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>Provider Credentials</span>
            <span
              className={cn(
                'rounded-full px-1.5 py-0.5 font-mono-tabular text-[10.5px] font-semibold leading-none',
                activeSubTab === 'credentials'
                  ? 'bg-accent-subtle text-plot'
                  : 'bg-well text-muted',
              )}
            >
              {canViewCredentials ? externalCredentials.length : '—'}
            </span>
          </button>
        </div>

        {activeSubTab === 'catalog' ? (
          <div className="flex items-center gap-2 pb-2">
            {!canManageModels ? (
              <span data-testid="models-readonly-notice">
                <StatusTag label="Read-only · Org Admin required" tone="neutral" />
              </span>
            ) : null}
            <button
              type="button"
              id="models-refresh-btn"
              aria-label="Refresh model catalog and readiness"
              onClick={() => void loadCatalogWorkspace(true)}
              disabled={refreshing}
              className="ledger-btn-secondary h-8 px-2.5 text-xs"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')}
                aria-hidden="true"
              />
              Refresh
            </button>
            {canManageModels ? (
              <button
                type="button"
                id="btn-onboard-model"
                data-testid="btn-onboard-model"
                aria-label="Onboard AI model"
                onClick={() => setWizardOpen(true)}
                className="ledger-btn-primary h-8 px-3 text-xs"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Onboard Model
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* TAB 2: PROVIDER CREDENTIALS (Full-width, zero duplicate KPI stack) */}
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
            className="preline-card flex items-start gap-3 p-5 text-xs"
          >
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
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
        /* TAB 1: MODEL CATALOG — Preline CMS Posts Layout + Right 290px Governance Rail */
        <div className="space-y-4">
          {/* Downgrade Target Conflict Guard Banner */}
          {forceDisableConflict ? (
            <section
              role="alertdialog"
              aria-label="Downgrade target in use"
              data-testid="downgrade-target-conflict-banner"
              className="preline-card flex flex-wrap items-center justify-between gap-4 border-status-alert-border bg-status-alert-bg/60 p-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-alert" aria-hidden="true" />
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
              className="preline-card flex flex-wrap items-center justify-between gap-4 border-status-blocked-border bg-status-blocked-bg/55 p-4"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-blocked" aria-hidden="true" />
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
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {deleting ? 'Deleting…' : 'Confirm Delete'}
                </button>
              </div>
            </section>
          ) : null}

          <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_290px]">
            {/* LEFT MAIN CARD: Soft Search + Provider Filter Pills + 5-Column Hairline Table */}
            <section className="preline-card min-w-0 overflow-hidden bg-card">
              {/* Toolbar: Soft Search + Scrollable Provider Filter Pills */}
              <div className="space-y-3 border-b border-line px-4 py-3.5">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="relative flex-1 sm:max-w-sm">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                      aria-hidden="true"
                    />
                    <input
                      id="models-search-input"
                      data-testid="models-search-input"
                      type="search"
                      aria-label="Search models by name, route ID, or provider"
                      placeholder="Search models, route IDs, or providers…"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="preline-search-soft pl-8 pr-8"
                    />
                    {searchQuery ? (
                      <button
                        type="button"
                        aria-label="Clear model search"
                        onClick={() => setSearchQuery('')}
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-muted transition-colors hover:bg-card hover:text-ink"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted">
                    <span className="font-mono-tabular">
                      <strong className="font-semibold text-ink">{activeRoutedCount}</strong> /{' '}
                      {models.length} active routed
                    </span>
                  </div>
                </div>

                <div
                  role="group"
                  aria-label="Filter by provider"
                  className="flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto whitespace-nowrap no-scrollbar"
                >
                  {availableProviderFilters.map((p) => {
                    const active = providerFilter === p;
                    return (
                      <button
                        key={p}
                        type="button"
                        id={`models-filter-${p}`}
                        aria-pressed={active}
                        onClick={() => setProviderFilter(p)}
                        className={cn(
                          'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                          active
                            ? 'border-accent-border bg-accent-subtle text-plot'
                            : 'border-line bg-card text-mid hover:bg-well hover:text-ink',
                        )}
                      >
                        {p === 'all' ? `All (${models.length})` : formatProviderLabel(p)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 5-Column Preline Hairline Catalog Table (fits cleanly in ~820px left pane) */}
              {filteredModels.length === 0 ? (
                <PrelineEmptyState
                  title={
                    searchQuery.trim()
                      ? 'No models match your search'
                      : 'No models for selected provider'
                  }
                  description="Try clearing your search or provider filter, or onboard a Vertex AI Model Garden endpoint or external provider model."
                  actionLabel={
                    searchQuery.trim() || providerFilter !== 'all' ? 'Reset filters' : undefined
                  }
                  onAction={
                    searchQuery.trim() || providerFilter !== 'all'
                      ? () => {
                          setSearchQuery('');
                          setProviderFilter('all');
                        }
                      : undefined
                  }
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr>
                        <th className="ledger-th px-3.5">Model &amp; Route</th>
                        <th className="ledger-th px-2.5">Provider &amp; Boundary</th>
                        <th
                          className="ledger-th px-2.5 text-right"
                          title="Input / Output, Cached rate, and 90% auto-downgrade fallback per 1M tokens"
                        >
                          Pricing (/1M)
                        </th>
                        <th className="ledger-th px-2 text-center">Enabled</th>
                        {canManageModels ? (
                          <th className="ledger-th px-3.5 text-right">Actions</th>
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
                        const downgradeShort = m.downgradeTargetModelId
                          ? m.downgradeTargetModelId.replace(/^gemini-4-/, '')
                          : null;

                        return (
                          <tr
                            key={m.modelId}
                            data-testid={`model-row-${m.modelId}`}
                            className={cn(
                              'transition-colors hover:bg-surface-hover',
                              !m.enabled && 'opacity-70',
                            )}
                          >
                            {/* Col 1: Model & Route */}
                            <td className="min-w-[250px] max-w-[290px] px-3.5 py-3">
                              <div className="flex items-start gap-2.5">
                                <div className="mt-0.5 shrink-0">
                                  <ModelVendorIcon
                                    modelId={m.modelId}
                                    provider={m.provider}
                                    size={15}
                                    withChip
                                  />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-nowrap items-center gap-1.5">
                                    <p
                                      title={m.displayName}
                                      className="min-w-0 truncate font-semibold text-ink"
                                    >
                                      {m.displayName}
                                    </p>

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
                                      <span
                                        className="shrink-0"
                                        title="Model is disabled in the catalog and not routed to developers."
                                      >
                                        <StatusTag label="Disabled" tone="neutral" />
                                      </span>
                                    ) : isRouted ? (
                                      <span
                                        className="shrink-0"
                                        title={
                                          m.routeSyncStatus === 'synced'
                                            ? 'Registered live in LiteLLM DB (store_model_in_db)'
                                            : 'Served via baseline LiteLLM config.yaml'
                                        }
                                      >
                                        <StatusTag label="Routed" tone="healthy" />
                                      </span>
                                    ) : isTrueDrift ? (
                                      <span
                                        className="shrink-0"
                                        title="Enabled in Control Plane, but missing from live LiteLLM /v1/models. Click Sync to re-register without redeploying."
                                      >
                                        <StatusTag label="Drift" tone="alert" />
                                      </span>
                                    ) : needsRouteSync ? (
                                      <span
                                        className="shrink-0"
                                        title="Enabled model not yet synced to LiteLLM /v1/models. Click Sync to publish dynamically."
                                      >
                                        <StatusTag label="Pending" tone="alert" />
                                      </span>
                                    ) : null}
                                  </div>

                                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span
                                      title={m.modelId}
                                      className="truncate font-mono-tabular text-[11px] text-muted"
                                    >
                                      {m.modelId}
                                    </span>
                                    {canManageModels && needsRouteSync ? (
                                      <button
                                        type="button"
                                        id={`sync-model-${m.modelId}`}
                                        data-testid={`sync-model-${m.modelId}`}
                                        aria-label={`Sync route for ${m.displayName}`}
                                        disabled={syncingModelId === m.modelId}
                                        onClick={() => void handleSyncRoute(m)}
                                        className="inline-flex items-center gap-1 rounded border border-status-alert-border bg-status-alert-bg/60 px-1.5 py-0.5 text-[10.5px] font-semibold text-status-alert transition-colors hover:bg-status-alert-bg disabled:opacity-50"
                                      >
                                        <RefreshCw
                                          className={cn(
                                            'h-2.5 w-2.5',
                                            syncingModelId === m.modelId && 'animate-spin',
                                          )}
                                          strokeWidth={2}
                                          aria-hidden="true"
                                        />
                                        {syncingModelId === m.modelId ? 'Syncing…' : 'Sync'}
                                      </button>
                                    ) : null}
                                  </div>

                                  {m.deprecationNotice ? (
                                    <p
                                      title={m.deprecationNotice}
                                      className="mt-0.5 truncate text-[10.5px] text-status-alert"
                                    >
                                      {m.deprecationNotice}
                                    </p>
                                  ) : null}
                                </div>
                              </div>
                            </td>

                            {/* Col 2: Provider & Boundary */}
                            <td className="whitespace-nowrap px-2.5 py-3">
                              <div className="space-y-1">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-medium text-ink">
                                    {formatProviderLabel(m.provider)}
                                  </span>
                                  <span className="text-line-strong">·</span>
                                  <span className="text-muted">{formatTierLabel(m.tier)}</span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  {egress === 'external_egress' ? (
                                    <span
                                      title="External provider API key — inference traffic exits GCP VPC perimeter"
                                      className="inline-flex items-center gap-1 rounded border border-status-alert-border bg-status-alert-bg/45 px-1.5 py-0.5 text-[10.5px] font-medium text-status-alert"
                                    >
                                      <KeyRound className="h-2.5 w-2.5" strokeWidth={2} aria-hidden="true" />
                                      External Key
                                    </span>
                                  ) : (
                                    <span
                                      title="In-perimeter GCP Vertex AI keyless ADC authentication"
                                      className="inline-flex items-center gap-1 rounded border border-line bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-mid"
                                    >
                                      <Cloud className="h-2.5 w-2.5 text-positive" strokeWidth={2} aria-hidden="true" />
                                      Vertex ADC
                                    </span>
                                  )}
                                  <span className="font-mono-tabular text-[10.5px] text-muted">
                                    · {formatWireProtocolLabel(m.wireProtocol)}
                                  </span>
                                </div>
                              </div>
                            </td>

                            {/* Col 3: Pricing (/1M) + Cache + 90% Downgrade subline */}
                            <td
                              className="whitespace-nowrap px-2.5 py-3 text-right"
                              title={`Input ${formatModelRate(m.inputUsdPer1m)} / Output ${formatModelRate(m.outputUsdPer1m)} / Cached ${formatModelRate(m.cachedInputUsdPer1m)} per 1M tokens${m.downgradeTargetModelId ? ` · 90% fallback: ${m.downgradeTargetModelId}` : ' · Economy floor'}`}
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
                                {m.longContextMultiplier > 1 ? (
                                  <span className="ml-1 text-[10.5px] text-mid">
                                    · ×{m.longContextMultiplier.toFixed(1)}
                                  </span>
                                ) : null}
                              </div>
                              {m.downgradeTargetModelId ? (
                                <div
                                  title={`At ≥90% utilization, auto-downgrades to ${m.downgradeTargetModelId}`}
                                  className="mt-0.5 font-mono-tabular text-[10.5px] text-status-downgraded"
                                >
                                  90% → {downgradeShort}
                                </div>
                              ) : null}
                            </td>

                            {/* Col 4: Enabled Toggle */}
                            <td className="px-2 py-3 text-center">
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
                                    'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:opacity-45',
                                    m.enabled
                                      ? 'border-plot bg-plot'
                                      : 'border-line-strong bg-well',
                                  )}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      'inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform',
                                      m.enabled ? 'translate-x-4.5' : 'translate-x-0.5',
                                    )}
                                  />
                                </button>
                              ) : (
                                <StatusTag
                                  label={m.enabled ? 'On' : 'Off'}
                                  tone={m.enabled ? 'healthy' : 'neutral'}
                                />
                              )}
                            </td>

                            {/* Col 5: Compact Actions */}
                            {canManageModels ? (
                              <td className="whitespace-nowrap px-3.5 py-3 text-right">
                                <div className="inline-flex items-center justify-end gap-1">
                                  {canPromote ? (
                                    <button
                                      type="button"
                                      id={`promote-model-${m.modelId}`}
                                      data-testid={`promote-model-${m.modelId}`}
                                      aria-label={`Promote ${m.displayName} to GA`}
                                      title={`Promote ${m.displayName} to GA`}
                                      disabled={promotingModelId === m.modelId}
                                      onClick={() => void handlePromoteModel(m)}
                                      className="ledger-btn-secondary h-7 border-accent-border bg-accent-subtle/50 px-2 py-0 text-[11px] text-plot hover:bg-accent-subtle"
                                    >
                                      <ShieldCheck className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                                      {promotingModelId === m.modelId ? '…' : 'Promote'}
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
                                    <Play className="h-3 w-3" aria-hidden="true" />
                                    Test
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
                                    <Edit3 className="h-3 w-3" aria-hidden="true" />
                                    Edit
                                  </button>

                                  <button
                                    type="button"
                                    id={`delete-model-${m.modelId}`}
                                    data-testid={`delete-model-${m.modelId}`}
                                    aria-label={`Delete ${m.displayName}`}
                                    title={`Delete ${m.displayName}`}
                                    onClick={() => setDeleteTarget(m)}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-line bg-card text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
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

            {/* RIGHT 290PX GOVERNANCE & READINESS RAIL (Preline CMS Signature) */}
            <aside aria-label="Governance and readiness rail" className="min-w-0 space-y-4">
              {/* Card 1: Pre-Flight Readiness (5 Checks) */}
              <section
                id="models-readiness-checks-panel"
                data-testid="models-readiness-checks-panel"
                aria-label="Pre-flight readiness checks"
                className="preline-card overflow-hidden bg-card"
              >
                <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-xs font-semibold text-ink">Pre-Flight Readiness</h2>
                    {readiness ? (
                      <StatusTag
                        label={`${passedReadinessCount}/${readiness.checks.length}`}
                        tone={
                          readiness.overallStatus === 'blocked'
                            ? 'blocked'
                            : readiness.overallStatus === 'degraded'
                              ? 'alert'
                              : 'healthy'
                        }
                        mono
                      />
                    ) : null}
                  </div>
                  <button
                    type="button"
                    id="btn-recheck-readiness"
                    aria-label="Re-check prerequisite readiness"
                    disabled={refreshing}
                    onClick={() => void loadCatalogWorkspace(true)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-50"
                  >
                    <RefreshCw
                      className={cn('h-3 w-3', refreshing && 'animate-spin')}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    Re-check
                  </button>
                </div>

                {routerReadinessState === 'drift' && canManageModels ? (
                  <div className="flex items-center justify-between gap-2 border-b border-status-alert-border bg-status-alert-bg/40 px-4 py-2.5 text-[11.5px]">
                    <span className="font-medium text-status-alert">
                      {pluralize(driftedActiveModels.length, 'route')} missing in Gateway
                    </span>
                    <button
                      type="button"
                      id="btn-sync-all-drifted"
                      data-testid="btn-sync-all-drifted"
                      aria-label="Sync all drifted model routes"
                      disabled={syncingAllDrift}
                      onClick={() => void handleSyncAllDrifted()}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-status-alert-border bg-card px-2 py-0.5 text-[11px] font-semibold text-status-alert transition-colors hover:bg-status-alert-bg disabled:opacity-50"
                    >
                      <RefreshCw
                        className={cn('h-3 w-3', syncingAllDrift && 'animate-spin')}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                      {syncingAllDrift ? 'Syncing…' : 'Sync Drift'}
                    </button>
                  </div>
                ) : null}

                {readiness && readiness.checks.length > 0 ? (
                  <ul className="divide-y divide-line">
                    {readiness.checks.map((chk) => {
                      const signalLevel =
                        chk.status === 'pass'
                          ? 'healthy'
                          : chk.status === 'warn'
                            ? 'medium'
                            : 'high';
                      return (
                        <li
                          key={chk.id}
                          data-testid={`models-readiness-check-${chk.id}`}
                          title={chk.remediation ? `${chk.detail} — ${chk.remediation}` : chk.detail}
                          className="px-4 py-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <SignalStrengthBars level={signalLevel} />
                              <span className="truncate text-xs font-medium text-ink">
                                {chk.label}
                              </span>
                            </div>
                            <span className="shrink-0 font-mono-tabular text-[11px] text-muted">
                              {typeof chk.latencyMs === 'number'
                                ? formatLatency(chk.latencyMs)
                                : chk.status.toUpperCase()}
                            </span>
                          </div>
                          <p className="mt-1 line-clamp-2 pl-5 text-[11px] leading-snug text-muted">
                            {chk.detail}
                          </p>
                          {chk.remediation && chk.status !== 'pass' ? (
                            <p className="mt-1 line-clamp-2 pl-5 text-[10.5px] font-medium text-status-alert">
                              {chk.remediation}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="space-y-2 p-4 text-xs text-mid">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-positive" strokeWidth={1.75} aria-hidden="true" />
                      <span className="font-medium text-ink">
                        {activeRoutedCount} / {models.length} routes active
                      </span>
                    </div>
                    <p className="text-[11px] text-muted">
                      Pricing, toggles, and 90% auto-downgrades sync live to Gateway Redis (15s TTL).
                    </p>
                  </div>
                )}
              </section>

              {/* Card 2: Egress & Vault Summary */}
              <section
                aria-label="Egress and credential vault summary"
                data-testid="models-executive-readiness-strip"
                className="preline-card space-y-3.5 bg-card p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold text-ink">Egress &amp; Vault</h2>
                  <StatusTag
                    label={externalKeyModelCount > 0 ? 'HYBRID EGRESS' : 'IN-PERIMETER GCP'}
                    tone={externalKeyModelCount > 0 ? 'cobalt' : 'healthy'}
                    mono
                  />
                </div>

                <div className="space-y-3">
                  <div
                    role="img"
                    aria-label={`Egress boundary split: ${inPerimeterVertexCount} In-Perimeter Vertex, ${externalKeyModelCount} External Key`}
                    className="flex h-2 w-full items-center gap-1 overflow-hidden rounded-full bg-well"
                  >
                    {egressSegments
                      .filter((seg) => seg.pct > 0)
                      .map((seg) => (
                        <div
                          key={seg.id}
                          title={`${seg.label}: ${seg.count} (${seg.pct}%)`}
                          className={cn(
                            'h-full min-w-[6px] rounded-full transition-[width] duration-300 ease-out',
                            seg.colorClass,
                          )}
                          style={{ width: `${seg.pct}%` }}
                        />
                      ))}
                  </div>

                  <div className="space-y-2">
                    {egressSegments.map((seg) => (
                      <div
                        key={seg.id}
                        className="flex min-w-0 items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <SignalStrengthBars level={seg.signalLevel} />
                          <span className="leading-snug font-medium text-mid">{seg.label}</span>
                        </div>
                        <div className="flex shrink-0 items-baseline gap-1 font-mono-tabular">
                          <span className="text-[15px] font-semibold text-ink">{seg.count}</span>
                          <span className="text-[11px] text-muted">({seg.pct}%)</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-2 rounded-lg border border-line bg-paper p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-ink">
                      <ShieldCheck
                        className="h-3.5 w-3.5 shrink-0 text-positive"
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <span className="truncate">GCP ADC (Keyless)</span>
                    </span>
                    <StatusTag
                      label={allowManagedVaultApiKeys ? 'SM + VAULT' : 'SM ONLY'}
                      tone={allowManagedVaultApiKeys ? 'cobalt' : 'healthy'}
                      mono
                    />
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted">
                    {canViewCredentials
                      ? `${pluralize(externalCredentials.length, 'external credential')} configured · `
                      : 'Org Admin vault · '}
                    Zero plaintext keys stored in Control Plane DB.
                  </p>
                </div>

                <button
                  type="button"
                  id="btn-quick-switch-credentials"
                  data-testid="btn-quick-switch-credentials"
                  aria-label="Manage Provider Credentials Vault"
                  onClick={() => selectSubTab('credentials')}
                  className="flex w-full items-center justify-between rounded-lg border border-line bg-paper px-3 py-2 text-xs font-medium text-plot transition-colors hover:border-line-strong hover:bg-well"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <KeyRound className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    Manage Vault
                  </span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
                </button>
              </section>
            </aside>
          </div>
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

            {/* Ordered Reliability Fallback Chain (`fallbackModelIds`) */}
            <div
              data-testid="model-fallback-chain-editor"
              className="space-y-2.5 rounded-lg border border-line bg-paper/60 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <label htmlFor="model-add-fallback-select" className="ledger-label mb-0">
                    Fallback models
                  </label>
                  <p className="mt-0.5 text-[11px] text-muted">
                    Tried in this order when the model answers with an error, such as too many
                    requests or a server error. A model that is only slow is not replaced.
                  </p>
                </div>
                {fallbackModelIds.length > 0 ? (
                  <span className="rounded-full border border-blue-2 bg-blue-1 px-2 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-blue-5">
                    {fallbackModelIds.length} hop{fallbackModelIds.length === 1 ? '' : 's'}
                  </span>
                ) : null}
              </div>

              {fallbackModelIds.length > 0 ? (
                <>
                  <div className="flex flex-wrap items-center gap-1 rounded-md border border-line bg-card px-2.5 py-1.5 font-mono-tabular text-[11px] text-mid">
                    <span className="font-semibold text-ink">{editingModel.modelId}</span>
                    {fallbackModelIds.map((fbId) => (
                      <React.Fragment key={`chain-${fbId}`}>
                        <ArrowRight className="h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                        <span className="text-plot">{fbId}</span>
                      </React.Fragment>
                    ))}
                  </div>

                  <ol className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-card">
                    {fallbackModelIds.map((fbId, idx) => {
                      const entry = models.find((item) => item.modelId === fbId);
                      return (
                        <li
                          key={fbId}
                          data-testid={`fallback-model-item-${fbId}`}
                          className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-well font-mono-tabular text-[10.5px] font-semibold text-mid">
                              {idx + 1}
                            </span>
                            <div className="min-w-0">
                              <p className="truncate font-mono-tabular font-medium text-ink">
                                {fbId}
                              </p>
                              {entry ? (
                                <p className="truncate text-[10.5px] text-muted">
                                  {entry.displayName} · {formatTierLabel(entry.tier)}
                                </p>
                              ) : null}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              aria-label={`Move ${fbId} up`}
                              disabled={idx === 0}
                              onClick={() => {
                                if (idx === 0) return;
                                setFallbackModelIds((prev) => {
                                  const next = [...prev];
                                  [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                                  return next;
                                });
                              }}
                              className="grid size-6 place-items-center rounded border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Move ${fbId} down`}
                              disabled={idx === fallbackModelIds.length - 1}
                              onClick={() => {
                                if (idx === fallbackModelIds.length - 1) return;
                                setFallbackModelIds((prev) => {
                                  const next = [...prev];
                                  [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
                                  return next;
                                });
                              }}
                              className="grid size-6 place-items-center rounded border border-line bg-card text-mid transition-colors hover:bg-well hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove ${fbId} from fallback chain`}
                              onClick={() =>
                                setFallbackModelIds((prev) => prev.filter((id) => id !== fbId))
                              }
                              className="grid size-6 place-items-center rounded border border-line bg-card text-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </>
              ) : null}

              {fallbackModelIds.length < 16 ? (
                <select
                  id="model-add-fallback-select"
                  data-testid="model-add-fallback-select"
                  value=""
                  onChange={(e) => {
                    const nextId = e.target.value;
                    if (!nextId) return;
                    setFallbackModelIds((prev) =>
                      prev.includes(nextId) ? prev : [...prev, nextId],
                    );
                  }}
                  className="ledger-input font-mono-tabular text-xs"
                >
                  <option value="">+ Add fallback model to chain…</option>
                  {models
                    .filter(
                      (item) =>
                        item.modelId !== editingModel.modelId &&
                        !fallbackModelIds.includes(item.modelId),
                    )
                    .map((item) => (
                      <option key={item.modelId} value={item.modelId}>
                        {item.modelId} — {item.displayName} ({formatTierLabel(item.tier)})
                      </option>
                    ))}
                </select>
              ) : null}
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
