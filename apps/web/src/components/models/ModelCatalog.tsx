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
} from '@agy/shared';
import { computeCostBreakdown } from '@agy/shared';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  MinusCircle,
  Play,
  RefreshCw,
  Search,
  X,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  deleteModel,
  getModelOnboardingReadiness,
  getModels,
  promoteModelLifecycle,
  syncModelToGateway,
  testCandidateModel,
  testModelLive,
  updateModel,
} from '../../api/client';
import { Link, useRoute } from '../../router';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import {
  formatDisplayCurrency,
  formatLatency,
  formatModelRate,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
  pluralize,
} from '../../utils/format';
import { sanitizePlainText } from '../finops/finopsFormat';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { BudgetDecisionTag, ModelArmorVerdictTag, StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { MenuButton, type MenuItem } from '../ui/Menu';
import { EmptyNote, FactList, LoadError, Skeleton, linkClass } from '../ui/Page';
import { ModelOnboardingWizard, type ModelWizardTeamOption } from './ModelOnboardingWizard';

const DEFAULT_TEST_PROMPT = 'Reply with OK and your model name in one short sentence.';

type StatusFilter = 'all' | 'on' | 'off' | 'pilot' | 'draft' | 'deprecated';

export interface ModelCatalogProps {
  wizardOpen?: boolean;
  onWizardOpenChange?: (open: boolean) => void;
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

function formatBackendPlain(model: ModelCatalogEntry): string {
  switch (resolveDeploymentBackend(model)) {
    case 'vertex_model_garden_maas':
      return 'Vertex AI';
    case 'vertex_dedicated_endpoint':
      return 'Vertex AI dedicated';
    case 'external_provider_key':
      return 'External key';
    case 'openai_compatible_custom':
      return 'Custom endpoint';
  }
}

function formatReadinessLabel(id: string, fallback: string): string {
  switch (id) {
    case 'gateway_router':
      return 'Gateway';
    case 'redis_policy_sync':
      return 'Budget cache';
    case 'vertex_ai_adc':
      return 'Google Cloud access';
    case 'model_armor_guardrail':
      return 'Model Armor';
    case 'credential_vault':
      return 'Provider keys';
    default:
      return sanitizePlainText(fallback);
  }
}

function formatReadinessDetail(id: string, detail: string, status: string): string {
  if (id === 'gateway_router' && status === 'warn') {
    return 'Running in local stand-in mode. Model changes stay local until a live gateway is connected.';
  }
  if (id === 'vertex_ai_adc' && status === 'warn') {
    return 'No default Google Cloud project is set. Enter a project ID when adding Vertex AI models.';
  }
  return sanitizePlainText(
    detail
      .replace(
        /\b(LITELLM_INTERNAL_URL|LITELLM_MASTER_KEY|GCP_PROJECT_ID|LITELLM_SALT_KEY)\b/g,
        'deployment setting',
      )
      .replace(/\bControl Plane\b/gi, 'console'),
  );
}

function renderCheckIcon(status: ModelCandidateTestCheck['status']) {
  switch (status) {
    case 'pass':
      return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-positive" strokeWidth={1.75} aria-hidden="true" />;
    case 'warn':
      return <MinusCircle className="mt-0.5 size-4 shrink-0 text-status-alert" strokeWidth={1.75} aria-hidden="true" />;
    case 'fail':
      return <XCircle className="mt-0.5 size-4 shrink-0 text-status-blocked" strokeWidth={1.75} aria-hidden="true" />;
    case 'skipped':
      return <MinusCircle className="mt-0.5 size-4 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />;
  }
}

function matchesStatusFilter(m: ModelCatalogEntry, filter: StatusFilter): boolean {
  const lifecycle = resolveLifecycleStatus(m);
  switch (filter) {
    case 'all':
      return true;
    case 'on':
      return m.enabled && lifecycle === 'active';
    case 'off':
      return !m.enabled && lifecycle !== 'draft';
    case 'pilot':
      return lifecycle === 'pilot';
    case 'draft':
      return lifecycle === 'draft';
    case 'deprecated':
      return lifecycle === 'deprecated';
  }
}

export function ModelCatalog({ wizardOpen = false, onWizardOpenChange }: ModelCatalogProps) {
  const { route, setParams, navigate } = useRoute();
  const { can, access, tree } = useSession();
  const { pushToast } = useToast();

  const canManageModels = can.canManageModelsAndVault;
  const canViewReadiness = canManageModels || access.role === 'bu_admin';
  const canOpenTest = can.canUseGatewaySimulator && access.canTestModels;

  const searchQuery = route.params.q ?? '';
  const providerFilter = (route.params.source as ModelProvider | undefined) ?? 'all';
  const rawStatus = route.params.status;
  const statusFilter: StatusFilter =
    rawStatus === 'on' ||
    rawStatus === 'off' ||
    rawStatus === 'pilot' ||
    rawStatus === 'draft' ||
    rawStatus === 'deprecated'
      ? rawStatus
      : 'all';
  const selectedItemId = route.params.item ?? null;

  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [readiness, setReadiness] = useState<ModelOnboardingReadinessResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [busyModelId, setBusyModelId] = useState<string | null>(null);
  const [syncingModelId, setSyncingModelId] = useState<string | null>(null);
  const [syncingAllDrift, setSyncingAllDrift] = useState(false);
  const [promotingModelId, setPromotingModelId] = useState<string | null>(null);

  // Edit drawer form state
  const [displayName, setDisplayName] = useState('');
  const [tier, setTier] = useState<ModelTier>('frontier');
  const [enabled, setEnabled] = useState(true);
  const [inputUsd, setInputUsd] = useState('2.00');
  const [outputUsd, setOutputUsd] = useState('10.00');
  const [cachedUsd, setCachedUsd] = useState('0.10');
  const [thinkingUsd, setThinkingUsd] = useState('10.00');
  const [longThreshold, setLongThreshold] = useState('1000000');
  const [longMultiplier, setLongMultiplier] = useState('1.0');
  const [downgradeTarget, setDowngradeTarget] = useState('');
  const [fallbackModelIds, setFallbackModelIds] = useState<string[]>([]);
  const [markDeprecated, setMarkDeprecated] = useState(false);
  const [deprecationNotice, setDeprecationNotice] = useState('');
  const [replacementModelId, setReplacementModelId] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Draft preflight promotion inside drawer
  const [promoteNextStage, setPromoteNextStage] = useState<'active' | 'pilot'>('active');
  const [promotePilotTeamIds, setPromotePilotTeamIds] = useState<string[]>([]);
  const [promoteComplianceAck, setPromoteComplianceAck] = useState(false);
  const [promoteTesting, setPromoteTesting] = useState(false);
  const [promoteTestResult, setPromoteTestResult] = useState<ModelCandidateTestResponse | null>(
    null,
  );
  const [promoteTestError, setPromoteTestError] = useState<string | null>(null);
  const [promotingDraft, setPromotingDraft] = useState(false);

  // Quick live check inside drawer
  const [showQuickProbe, setShowQuickProbe] = useState(false);
  const [probePrompt, setProbePrompt] = useState(DEFAULT_TEST_PROMPT);
  const [runningProbe, setRunningProbe] = useState(false);
  const [probeResult, setProbeResult] = useState<ModelLiveTestResponse | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // Dialogs
  const [deleteTarget, setDeleteTarget] = useState<ModelCatalogEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [forceDisableConflict, setForceDisableConflict] = useState<{
    model: ModelCatalogEntry;
    message: string;
  } | null>(null);

  const wizardTeams = useMemo<ModelWizardTeamOption[]>(() => {
    if (!tree) return [];
    const list: ModelWizardTeamOption[] = [];
    for (const org of tree.organizations) {
      for (const bu of org.businessUnits) {
        for (const team of bu.teams) {
          list.push({
            teamId: team.teamId,
            name: team.name,
            buId: bu.buId,
            buName: bu.name,
            active: team.active,
          });
        }
      }
    }
    return list;
  }, [tree]);

  const teamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of wizardTeams) map.set(t.teamId, t.name);
    return map;
  }, [wizardTeams]);

  const modelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) map.set(m.modelId, m.displayName);
    return map;
  }, [models]);

  const loadCatalog = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);
      setError(null);
      try {
        const [modelsList, readinessRes] = await Promise.all([
          getModels(),
          canViewReadiness ? getModelOnboardingReadiness().catch(() => null) : Promise.resolve(null),
        ]);
        setModels(modelsList);
        if (readinessRes) setReadiness(readinessRes);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Model catalog could not be loaded.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [canViewReadiness],
  );

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

  const selectedModel = useMemo(
    () => (selectedItemId ? (models.find((m) => m.modelId === selectedItemId) ?? null) : null),
    [models, selectedItemId],
  );

  // Hydrate drawer form when selected model changes
  useEffect(() => {
    if (!selectedModel) return;
    const lifecycle = resolveLifecycleStatus(selectedModel);
    setDisplayName(selectedModel.displayName);
    setTier(selectedModel.tier);
    setEnabled(selectedModel.enabled);
    setInputUsd(String(selectedModel.inputUsdPer1m));
    setOutputUsd(String(selectedModel.outputUsdPer1m));
    setCachedUsd(String(selectedModel.cachedInputUsdPer1m));
    setThinkingUsd(String(selectedModel.thinkingOutputUsdPer1m));
    setLongThreshold(String(selectedModel.longContextThreshold));
    setLongMultiplier(String(selectedModel.longContextMultiplier));
    setDowngradeTarget(selectedModel.downgradeTargetModelId ?? '');
    setFallbackModelIds(
      Array.isArray(selectedModel.fallbackModelIds)
        ? selectedModel.fallbackModelIds.filter((id) => id !== selectedModel.modelId)
        : [],
    );
    setMarkDeprecated(lifecycle === 'deprecated');
    setDeprecationNotice(selectedModel.deprecationNotice ?? '');
    setReplacementModelId(selectedModel.replacementModelId ?? '');
    setFormError(null);

    setPromoteNextStage('active');
    setPromotePilotTeamIds(
      selectedModel.pilotTeamIds && selectedModel.pilotTeamIds.length > 0
        ? selectedModel.pilotTeamIds
        : wizardTeams[0]
          ? [wizardTeams[0].teamId]
          : [],
    );
    setPromoteComplianceAck(Boolean(selectedModel.complianceApprovedAt));
    setPromoteTestResult(null);
    setPromoteTestError(null);

    setShowQuickProbe(false);
    setProbePrompt(DEFAULT_TEST_PROMPT);
    setProbeResult(null);
    setProbeError(null);
  }, [selectedModel, wizardTeams]);

  const openDrawer = useCallback(
    (modelId: string) => {
      setParams({ item: modelId });
    },
    [setParams],
  );

  const closeDrawer = useCallback(() => {
    setParams({ item: undefined });
  }, [setParams]);

  const providerOptions = useMemo<ModelProvider[]>(() => {
    const present = Array.from(new Set(models.map((m) => m.provider)));
    present.sort((a, b) => formatProviderLabel(a).localeCompare(formatProviderLabel(b)));
    return present;
  }, [models]);

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter !== 'all' && m.provider !== providerFilter) return false;
      if (!matchesStatusFilter(m, statusFilter)) return false;
      if (!q) return true;
      return (
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q) ||
        formatProviderLabel(m.provider).toLowerCase().includes(q) ||
        (m.downgradeTargetModelId &&
          (modelNameById.get(m.downgradeTargetModelId) ?? m.downgradeTargetModelId)
            .toLowerCase()
            .includes(q))
      );
    });
  }, [models, providerFilter, statusFilter, searchQuery, modelNameById]);

  const driftedActiveModels = useMemo(
    () => models.filter((m) => m.enabled && m.routeSyncStatus === 'drift_missing_in_gateway'),
    [models],
  );

  const readinessFailures = useMemo(
    () => (readiness?.checks ?? []).filter((c) => c.status === 'fail'),
    [readiness],
  );
  const readinessWarnings = useMemo(
    () => (readiness?.checks ?? []).filter((c) => c.status === 'warn'),
    [readiness],
  );

  const sampleCost = useMemo(() => {
    return computeCostBreakdown({
      modelId: selectedModel?.modelId || 'preview',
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
  }, [selectedModel?.modelId, inputUsd, outputUsd, cachedUsd, thinkingUsd, longThreshold, longMultiplier]);

  async function handleToggleEnabled(m: ModelCatalogEntry, force = false) {
    if (!canManageModels) return;
    if (resolveLifecycleStatus(m) === 'draft') {
      openDrawer(m.modelId);
      pushToast({
        variant: 'info',
        title: `${m.displayName} must pass preflight checks first`,
        description: 'Run the preflight check in the model drawer before turning it on.',
      });
      return;
    }
    setBusyModelId(m.modelId);
    setForceDisableConflict(null);
    try {
      await updateModel(m.modelId, { enabled: !m.enabled }, force ? { force: true } : undefined);
      pushToast({
        variant: 'success',
        title: `${m.displayName} turned ${!m.enabled ? 'on' : 'off'}`,
        description: 'The gateway catalog updates within 15 seconds.',
      });
      await loadCatalog(true);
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
          title: 'Could not update model',
          description: err instanceof Error ? err.message : 'Unable to save model change.',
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
        title: `Synced ${m.displayName} to the gateway`,
      });
      await loadCatalog(true);
    } catch (err) {
      const isVaultKeyNeeded =
        err instanceof ApiError && err.code === 'API_KEY_REQUIRED_FOR_SYNC';
      pushToast({
        variant: isVaultKeyNeeded ? 'warning' : 'error',
        title: isVaultKeyNeeded ? 'Provider key needed to sync' : 'Could not sync route',
        description: isVaultKeyNeeded
          ? 'Rotate or re-enter the external key under Provider keys before syncing.'
          : err instanceof Error
            ? err.message
            : 'Unable to sync model route.',
      });
    } finally {
      setSyncingModelId(null);
    }
  }

  async function handleSyncAllDrifted() {
    if (!canManageModels || driftedActiveModels.length === 0) return;
    setSyncingAllDrift(true);
    let synced = 0;
    let failed = 0;
    for (const model of driftedActiveModels) {
      try {
        await syncModelToGateway(model.modelId);
        synced += 1;
      } catch {
        failed += 1;
      }
    }
    setSyncingAllDrift(false);
    pushToast({
      variant: failed === 0 ? 'success' : 'warning',
      title:
        failed === 0
          ? `Synced ${pluralize(synced, 'model')}`
          : `Synced ${synced}, ${failed} could not sync`,
    });
    await loadCatalog(true);
  }

  async function handlePromotePilotToEveryone(m: ModelCatalogEntry) {
    if (!canManageModels) return;
    setPromotingModelId(m.modelId);
    try {
      await promoteModelLifecycle(m.modelId, { lifecycleStatus: 'active' });
      pushToast({
        variant: 'success',
        title: `${m.displayName} is now available to everyone`,
      });
      await loadCatalog(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not promote model',
        description: err instanceof Error ? err.message : 'Unable to update rollout stage.',
      });
    } finally {
      setPromotingModelId(null);
    }
  }

  async function runDraftPreFlight(model: ModelCatalogEntry) {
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
      setPromoteTestError(err instanceof Error ? err.message : 'Preflight check failed.');
    } finally {
      setPromoteTesting(false);
    }
  }

  async function handleConfirmDraftPromotion() {
    if (!selectedModel || !promoteTestResult?.verificationToken) return;
    const needsComplianceAck =
      resolveEgressBoundary(selectedModel) === 'external_egress' &&
      !selectedModel.complianceApprovedAt;
    if (needsComplianceAck && !promoteComplianceAck) return;
    if (promoteNextStage === 'pilot' && promotePilotTeamIds.length === 0) return;

    setPromotingDraft(true);
    try {
      await promoteModelLifecycle(selectedModel.modelId, {
        lifecycleStatus: promoteNextStage,
        verificationToken: promoteTestResult.verificationToken,
        ...(promoteNextStage === 'pilot' ? { pilotTeamIds: promotePilotTeamIds } : {}),
        ...(needsComplianceAck ? { complianceAcknowledged: true } : {}),
      });
      pushToast({
        variant: 'success',
        title:
          promoteNextStage === 'active'
            ? `${selectedModel.displayName} is now on for everyone`
            : `${selectedModel.displayName} is now on in Pilot`,
      });
      setPromoteTestResult(null);
      await loadCatalog(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not turn on model',
        description: err instanceof Error ? err.message : 'Unable to promote draft model.',
      });
    } finally {
      setPromotingDraft(false);
    }
  }

  async function handleRunQuickProbe(model: ModelCatalogEntry) {
    setShowQuickProbe(true);
    setRunningProbe(true);
    setProbeError(null);
    try {
      const res = await testModelLive(model.modelId, {
        prompt: probePrompt.trim() || DEFAULT_TEST_PROMPT,
        maxOutputTokens: 256,
      });
      setProbeResult(res);
      if (!res.ok) {
        pushToast({
          variant: 'warning',
          title: `Quick check returned status ${res.httpStatus}`,
          description: res.error ?? 'Model did not complete the request.',
        });
      }
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Quick check failed.');
    } finally {
      setRunningProbe(false);
    }
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedModel || !canManageModels) return;
    setFormError(null);
    setSaving(true);
    try {
      const currentLifecycle = resolveLifecycleStatus(selectedModel);
      const nextLifecycle: ModelLifecycleStatus =
        currentLifecycle === 'draft' || currentLifecycle === 'pilot'
          ? markDeprecated
            ? 'deprecated'
            : currentLifecycle
          : markDeprecated
            ? 'deprecated'
            : 'active';

      await updateModel(selectedModel.modelId, {
        displayName: displayName.trim(),
        tier,
        enabled: currentLifecycle === 'draft' && !markDeprecated ? selectedModel.enabled : enabled,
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
        title: `Saved changes for ${displayName.trim() || selectedModel.displayName}`,
        description: 'Pricing and fallback rules take effect within 15 seconds.',
      });
      closeDrawer();
      await loadCatalog(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save model changes.');
    } finally {
      setSaving(false);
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
      });
      if (selectedItemId === deleteTarget.modelId) closeDrawer();
      setDeleteTarget(null);
      await loadCatalog(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not delete model',
        description: err instanceof Error ? err.message : 'Delete failed.',
      });
    } finally {
      setDeleting(false);
    }
  }

  function whoCanUseText(m: ModelCatalogEntry): string {
    const lifecycle = resolveLifecycleStatus(m);
    if (lifecycle === 'draft') return 'Not available yet';
    if (!m.enabled) return 'Nobody (turned off)';
    if (lifecycle === 'pilot') {
      const ids = m.pilotTeamIds ?? [];
      if (ids.length === 1) {
        return `Pilot · ${teamNameById.get(ids[0]) ?? '1 team'}`;
      }
      if (ids.length > 1) return `Pilot · ${pluralize(ids.length, 'team')}`;
      return 'Pilot teams';
    }
    return 'Everyone';
  }

  function fallbackSummary(m: ModelCatalogEntry): { primary: string; secondary?: string } {
    const downgradeName = m.downgradeTargetModelId
      ? (modelNameById.get(m.downgradeTargetModelId) ?? m.downgradeTargetModelId)
      : null;
    const errorChain = (m.fallbackModelIds ?? []).filter((id) => id !== m.modelId);
    const firstErrorName = errorChain[0]
      ? (modelNameById.get(errorChain[0]) ?? errorChain[0])
      : null;
    const errorText = firstErrorName
      ? `On error: ${firstErrorName}${errorChain.length > 1 ? ` +${errorChain.length - 1}` : ''}`
      : undefined;
    const budgetText = downgradeName ? `At 90%: ${downgradeName}` : undefined;

    if (budgetText && errorText) return { primary: budgetText, secondary: errorText };
    if (budgetText) return { primary: budgetText };
    if (errorText) return { primary: errorText };
    return { primary: 'None' };
  }

  if (loading && models.length === 0) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-full max-w-md" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }

  if (error && models.length === 0) {
    return <LoadError what="Models" detail={error} onRetry={() => void loadCatalog(false)} />;
  }

  const selectedLifecycle = selectedModel ? resolveLifecycleStatus(selectedModel) : null;
  const draftPreFlightPassed = Boolean(
    promoteTestResult &&
      promoteTestResult.preFlightStatus === 'completed' &&
      promoteTestResult.verificationToken,
  );
  const draftNeedsComplianceAck = Boolean(
    selectedModel &&
      resolveEgressBoundary(selectedModel) === 'external_egress' &&
      !selectedModel.complianceApprovedAt,
  );
  const canConfirmDraftPromote = Boolean(
    draftPreFlightPassed &&
      !promoteTesting &&
      !promotingDraft &&
      (!draftNeedsComplianceAck || promoteComplianceAck) &&
      (promoteNextStage !== 'pilot' || promotePilotTeamIds.length > 0),
  );

  return (
    <div className="space-y-5">
      {/* Quiet alerts ONLY when drift or readiness issues exist */}
      {driftedActiveModels.length > 0 && canManageModels ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 border-y border-status-alert-border bg-status-alert-bg/40 px-4 py-3 text-body"
        >
          <p className="text-ink">
            {pluralize(driftedActiveModels.length, 'enabled model')} not yet synced to the gateway.
          </p>
          <button
            type="button"
            id="btn-sync-all-drifted"
            data-testid="btn-sync-all-drifted"
            disabled={syncingAllDrift}
            onClick={() => void handleSyncAllDrifted()}
            className="ledger-btn-secondary"
          >
            <RefreshCw
              className={cn('size-3.5', syncingAllDrift && 'animate-spin')}
              aria-hidden="true"
            />
            {syncingAllDrift ? 'Syncing…' : 'Sync all'}
          </button>
        </div>
      ) : null}

      {readinessFailures.length > 0 ? (
        <div
          data-testid="models-readiness-checks-panel"
          className="border-y border-line py-3 text-small"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-status-blocked">
              {pluralize(readinessFailures.length, 'platform check')} failed
            </p>
            <button
              type="button"
              onClick={() => void loadCatalog(true)}
              disabled={refreshing}
              className={linkClass}
            >
              {refreshing ? 'Checking…' : 'Re-check'}
            </button>
          </div>
          <ul className="mt-1.5 space-y-1 text-mid">
            {readinessFailures.map((chk) => (
              <li key={chk.id} data-testid={`models-readiness-check-${chk.id}`}>
                <strong className="font-medium text-ink">
                  {formatReadinessLabel(chk.id, chk.label)}:
                </strong>{' '}
                {formatReadinessDetail(chk.id, chk.detail, chk.status)}
              </li>
            ))}
          </ul>
        </div>
      ) : readinessWarnings.length > 0 ? (
        <div
          data-testid="models-readiness-checks-panel"
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-y border-line py-2.5 text-small text-mid"
        >
          <p>
            {readinessWarnings
              .map((chk) => formatReadinessDetail(chk.id, chk.detail, chk.status))
              .join(' ')}
          </p>
          <button
            type="button"
            onClick={() => void loadCatalog(true)}
            disabled={refreshing}
            className={cn(linkClass, 'shrink-0')}
          >
            {refreshing ? 'Checking…' : 'Re-check'}
          </button>
        </div>
      ) : null}

      {/* Filter toolbar (URL-synced) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <div className="relative w-full sm:max-w-xs">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              id="models-search-input"
              data-testid="models-search-input"
              type="search"
              aria-label="Search models"
              placeholder="Search models or providers…"
              value={searchQuery}
              onChange={(e) => setParams({ q: e.target.value || undefined })}
              className="preline-search-soft pl-8 pr-8"
            />
            {searchQuery ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setParams({ q: undefined })}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <select
            id="models-provider-filter"
            aria-label="Filter by provider"
            value={providerFilter}
            onChange={(e) =>
              setParams({ source: e.target.value === 'all' ? undefined : e.target.value })
            }
            className="ledger-input w-auto min-w-[150px]"
          >
            <option value="all">All providers</option>
            {providerOptions.map((p) => (
              <option key={p} value={p}>
                {formatProviderLabel(p)}
              </option>
            ))}
          </select>

          <select
            id="models-status-filter"
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) =>
              setParams({ status: e.target.value === 'all' ? undefined : e.target.value })
            }
            className="ledger-input w-auto min-w-[140px]"
          >
            <option value="all">All statuses</option>
            <option value="on">On</option>
            <option value="off">Off</option>
            <option value="pilot">Pilot</option>
            <option value="draft">Draft</option>
            <option value="deprecated">Deprecated</option>
          </select>
        </div>

        <div className="flex items-center gap-3 text-small text-muted">
          <span className="font-mono-tabular">
            {filteredModels.length} of {models.length}{' '}
            {models.length === 1 ? 'model' : 'models'}
          </span>
        </div>
      </div>

      {/* Clean hairline catalog table */}
      {filteredModels.length === 0 ? (
        <div className="border-y border-line">
          <EmptyNote
            title={
              searchQuery || providerFilter !== 'all' || statusFilter !== 'all'
                ? 'No models match these filters'
                : 'No models configured yet'
            }
            body="Clear your search or filters, or add a model to make it available through the gateway."
            action={
              searchQuery || providerFilter !== 'all' || statusFilter !== 'all' ? (
                <button
                  type="button"
                  onClick={() =>
                    setParams({ q: undefined, source: undefined, status: undefined })
                  }
                  className="ledger-btn-secondary"
                >
                  Reset filters
                </button>
              ) : null
            }
          />
        </div>
      ) : (
        <div className="relative overflow-x-auto rounded-xl border border-line bg-card">
          <table className="w-full border-collapse text-left text-body">
            <thead>
              <tr>
                <th scope="col" className="ledger-th">
                  Model and provider
                </th>
                <th scope="col" className="ledger-th text-right">
                  Price per 1M tokens
                </th>
                <th scope="col" className="ledger-th">
                  Who can use it
                </th>
                <th scope="col" className="ledger-th">
                  Fallback
                </th>
                <th scope="col" className="ledger-th">
                  Status
                </th>
                <th scope="col" aria-label="Actions" className="ledger-th text-right" />
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {filteredModels.map((m) => {
                const lifecycle = resolveLifecycleStatus(m);
                const needsSync =
                  m.enabled &&
                  lifecycle !== 'draft' &&
                  m.routeSyncStatus === 'drift_missing_in_gateway';
                const fb = fallbackSummary(m);

                const rowMenuItems: MenuItem[] = [
                  {
                    id: 'details',
                    label: canManageModels ? 'Edit details and fallback' : 'View details',
                    onSelect: () => openDrawer(m.modelId),
                  },
                ];
                if (canOpenTest && m.enabled) {
                  rowMenuItems.push({
                    id: 'test',
                    label: 'Test this model',
                    onSelect: () =>
                      navigate({ page: 'models', view: 'test', params: { q: m.modelId } }),
                  });
                }
                if (canManageModels) {
                  if (lifecycle === 'draft') {
                    rowMenuItems.push({
                      id: 'verify',
                      label: 'Run preflight check to turn on',
                      onSelect: () => openDrawer(m.modelId),
                    });
                  } else {
                    if (lifecycle === 'pilot') {
                      rowMenuItems.push({
                        id: 'promote',
                        label: 'Promote to everyone',
                        disabled: promotingModelId === m.modelId,
                        onSelect: () => void handlePromotePilotToEveryone(m),
                      });
                    }
                    if (needsSync) {
                      rowMenuItems.push({
                        id: 'sync',
                        label: 'Sync to gateway',
                        disabled: syncingModelId === m.modelId,
                        onSelect: () => void handleSyncRoute(m),
                      });
                    }
                    rowMenuItems.push({
                      id: 'toggle',
                      label: m.enabled ? 'Turn off' : 'Turn on',
                      disabled: busyModelId === m.modelId,
                      onSelect: () => void handleToggleEnabled(m),
                    });
                  }
                  rowMenuItems.push({
                    id: 'delete',
                    label: 'Delete model',
                    danger: true,
                    onSelect: () => setDeleteTarget(m),
                  });
                }

                return (
                  <tr
                    key={m.modelId}
                    data-testid={`model-row-${m.modelId}`}
                    onClick={() => openDrawer(m.modelId)}
                    className={cn(
                      'cursor-pointer transition-colors hover:bg-surface-hover',
                      !m.enabled && lifecycle !== 'draft' && 'text-mid',
                    )}
                  >
                    <td className="px-3.5 py-3 align-top">
                      <p className="font-semibold text-ink">{m.displayName}</p>
                      <p className="mt-0.5 text-small text-muted">
                        {formatProviderLabel(m.provider)} · {formatTierLabel(m.tier)} ·{' '}
                        {formatBackendPlain(m)}
                      </p>
                      {m.deprecationNotice ? (
                        <p className="mt-0.5 text-caption text-status-alert">
                          {m.deprecationNotice}
                        </p>
                      ) : null}
                    </td>

                    <td className="px-3.5 py-3 text-right align-top font-mono-tabular whitespace-nowrap">
                      <p className="text-body font-medium text-ink">
                        {formatModelRate(m.inputUsdPer1m)} / {formatModelRate(m.outputUsdPer1m)}
                      </p>
                      <p className="mt-0.5 text-caption text-muted">
                        Cached {formatModelRate(m.cachedInputUsdPer1m)}
                        {m.longContextMultiplier > 1
                          ? ` · ×${m.longContextMultiplier.toFixed(1)} long`
                          : ''}
                      </p>
                    </td>

                    <td className="px-3.5 py-3 align-top text-small text-ink">
                      {whoCanUseText(m)}
                    </td>

                    <td className="px-3.5 py-3 align-top text-small">
                      <p className={fb.primary === 'None' ? 'text-muted' : 'text-ink'}>
                        {fb.primary}
                      </p>
                      {fb.secondary ? (
                        <p className="mt-0.5 text-caption text-muted">{fb.secondary}</p>
                      ) : null}
                    </td>

                    <td className="px-3.5 py-3 align-top whitespace-nowrap">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {lifecycle === 'draft' ? (
                          <div>
                            <StatusTag label="Draft" tone="alert" />
                            <p className="mt-0.5 text-caption text-muted">
                              Needs preflight check
                            </p>
                          </div>
                        ) : lifecycle === 'pilot' ? (
                          <StatusTag label="Pilot" tone="cobalt" />
                        ) : lifecycle === 'deprecated' ? (
                          <StatusTag label="Deprecated" tone="alert" />
                        ) : m.enabled ? (
                          <span className="text-small text-ink">On</span>
                        ) : (
                          <span className="text-small text-muted">Off</span>
                        )}
                        {needsSync ? <StatusTag label="Needs sync" tone="alert" /> : null}
                      </div>
                    </td>

                    <td
                      className="px-3.5 py-3 text-right align-top whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <MenuButton
                        label={`Actions for ${m.displayName}`}
                        icon
                        items={rowMenuItems}
                        testId={`model-actions-${m.modelId}`}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Model Details & Editor Slide-Over Drawer */}
      <SlideOverDrawer
        open={selectedModel !== null}
        onClose={closeDrawer}
        title={selectedModel ? selectedModel.displayName : 'Model details'}
        subtitle={
          selectedModel
            ? `${formatProviderLabel(selectedModel.provider)} · ${formatBackendPlain(selectedModel)}`
            : undefined
        }
        widthClass="max-w-xl"
        testId="model-editor-drawer"
        footer={
          selectedModel && canManageModels ? (
            <>
              <button
                type="button"
                onClick={closeDrawer}
                disabled={saving}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="model-editor-form"
                id="model-editor-save"
                data-testid="model-editor-save"
                disabled={saving}
                className="ledger-btn-primary"
              >
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </>
          ) : (
            <button type="button" onClick={closeDrawer} className="ledger-btn-secondary">
              Close
            </button>
          )
        }
      >
        {selectedModel ? (
          <div className="space-y-6">
            {/* Quick action row */}
            <div className="flex flex-wrap items-center gap-3 border-b border-line pb-4 text-small">
              {canOpenTest && selectedModel.enabled ? (
                <Link
                  to={{ page: 'models', view: 'test', params: { q: selectedModel.modelId } }}
                  data-testid="drawer-test-model-link"
                  className={linkClass}
                >
                  Test this model
                </Link>
              ) : null}
              {canManageModels && selectedModel.enabled ? (
                <button
                  type="button"
                  data-testid="btn-quick-model-probe"
                  disabled={runningProbe}
                  onClick={() => void handleRunQuickProbe(selectedModel)}
                  className={linkClass}
                >
                  {runningProbe ? 'Checking…' : 'Run quick check'}
                </button>
              ) : null}
              {canManageModels && selectedLifecycle === 'pilot' ? (
                <button
                  type="button"
                  disabled={promotingModelId === selectedModel.modelId}
                  onClick={() => void handlePromotePilotToEveryone(selectedModel)}
                  className={linkClass}
                >
                  Promote to everyone
                </button>
              ) : null}
              {canManageModels &&
              selectedModel.enabled &&
              selectedModel.routeSyncStatus === 'drift_missing_in_gateway' ? (
                <button
                  type="button"
                  disabled={syncingModelId === selectedModel.modelId}
                  onClick={() => void handleSyncRoute(selectedModel)}
                  className={linkClass}
                >
                  Sync route to gateway
                </button>
              ) : null}
            </div>

            {/* Inline quick probe result */}
            {showQuickProbe ? (
              <div className="space-y-3 rounded-xl border border-line bg-paper p-4 text-small">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-ink">Quick model check</p>
                  <button
                    type="button"
                    aria-label="Hide quick check"
                    onClick={() => setShowQuickProbe(false)}
                    className="text-caption text-muted hover:text-ink"
                  >
                    Hide
                  </button>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    aria-label="Quick check prompt"
                    value={probePrompt}
                    onChange={(e) => setProbePrompt(e.target.value)}
                    className="ledger-input"
                  />
                  <button
                    type="button"
                    data-testid="btn-rerun-model-test"
                    disabled={runningProbe}
                    onClick={() => void handleRunQuickProbe(selectedModel)}
                    className="ledger-btn-secondary shrink-0"
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    {runningProbe ? 'Running…' : 'Run'}
                  </button>
                </div>
                {probeError ? (
                  <p className="text-status-blocked">{probeError}</p>
                ) : probeResult ? (
                  <div data-testid="model-test-result" className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <BudgetDecisionTag
                        decision={probeResult.budgetAction}
                        httpStatus={probeResult.httpStatus}
                      />
                      <ModelArmorVerdictTag verdict={probeResult.modelArmorVerdict} />
                      <span className="font-mono-tabular text-caption text-mid">
                        {formatLatency(probeResult.latencyMs)} ·{' '}
                        {formatDisplayCurrency(probeResult.usage.estimatedUsd, { decimals: 4 })} ·{' '}
                        {formatTokens(probeResult.usage.inputTokens)} in /{' '}
                        {formatTokens(probeResult.usage.outputTokens)} out
                      </span>
                    </div>
                    <div
                      data-testid="model-test-response-text"
                      className="max-h-40 overflow-y-auto rounded-lg border border-line bg-card p-3 text-body whitespace-pre-wrap text-ink"
                    >
                      {probeResult.ok
                        ? probeResult.responseText || 'Empty response'
                        : probeResult.error || probeResult.responseText || 'Request failed'}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Draft preflight verification flow */}
            {selectedLifecycle === 'draft' && canManageModels ? (
              <div className="space-y-3 rounded-xl border border-status-alert-border bg-status-alert-bg/35 p-4 text-small">
                <div>
                  <p className="font-semibold text-ink">Preflight check required to turn on</p>
                  <p className="mt-0.5 text-mid">
                    This model is saved as a draft. Run the preflight check to confirm credentials,
                    pricing, and a live response before turning it on for people.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={promoteTesting}
                    onClick={() => void runDraftPreFlight(selectedModel)}
                    className="ledger-btn-secondary"
                  >
                    <RefreshCw
                      className={cn('size-3.5', promoteTesting && 'animate-spin')}
                      aria-hidden="true"
                    />
                    {promoteTesting ? 'Checking…' : 'Run preflight check'}
                  </button>
                </div>

                {promoteTestError ? (
                  <p className="text-status-blocked">{promoteTestError}</p>
                ) : promoteTestResult ? (
                  <div className="divide-y divide-line rounded-lg border border-line bg-card">
                    {promoteTestResult.checks.map((chk) => (
                      <div key={chk.id} className="flex items-start gap-2.5 p-3">
                        {renderCheckIcon(chk.status)}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-ink">
                              {sanitizePlainText(chk.label)}
                            </span>
                            {typeof chk.latencyMs === 'number' ? (
                              <span className="font-mono-tabular text-caption text-muted">
                                {formatLatency(chk.latencyMs)}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-caption text-mid">
                            {sanitizePlainText(chk.detail)}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {draftPreFlightPassed ? (
                  <div className="space-y-3 border-t border-line pt-3">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setPromoteNextStage('active')}
                        className={cn(
                          'rounded-lg border px-3 py-1.5 text-small font-medium',
                          promoteNextStage === 'active'
                            ? 'border-plot bg-accent-subtle text-ink'
                            : 'border-line bg-card text-mid',
                        )}
                      >
                        Everyone
                      </button>
                      <button
                        type="button"
                        onClick={() => setPromoteNextStage('pilot')}
                        className={cn(
                          'rounded-lg border px-3 py-1.5 text-small font-medium',
                          promoteNextStage === 'pilot'
                            ? 'border-plot bg-accent-subtle text-ink'
                            : 'border-line bg-card text-mid',
                        )}
                      >
                        Pilot teams
                      </button>
                    </div>

                    {promoteNextStage === 'pilot' && wizardTeams.length > 0 ? (
                      <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-line bg-card p-2.5">
                        {wizardTeams.map((t) => (
                          <label
                            key={t.teamId}
                            className="flex cursor-pointer items-center gap-2 py-1 text-small text-ink"
                          >
                            <input
                              type="checkbox"
                              checked={promotePilotTeamIds.includes(t.teamId)}
                              onChange={(e) =>
                                setPromotePilotTeamIds((prev) =>
                                  e.target.checked
                                    ? Array.from(new Set([...prev, t.teamId]))
                                    : prev.filter((id) => id !== t.teamId),
                                )
                              }
                              className="size-4 accent-plot"
                            />
                            <span>{t.name}</span>
                            {t.buName ? (
                              <span className="text-caption text-muted">({t.buName})</span>
                            ) : null}
                          </label>
                        ))}
                      </div>
                    ) : null}

                    {draftNeedsComplianceAck ? (
                      <label className="flex cursor-pointer items-start gap-2 text-small text-ink">
                        <input
                          type="checkbox"
                          checked={promoteComplianceAck}
                          onChange={(e) => setPromoteComplianceAck(e.target.checked)}
                          className="mt-0.5 size-4 shrink-0 accent-plot"
                        />
                        <span>
                          I understand prompts for this model leave Google Cloud and are sent to an
                          external provider.
                        </span>
                      </label>
                    ) : null}

                    <button
                      type="button"
                      id="btn-confirm-promote-draft"
                      data-testid="btn-confirm-promote-draft"
                      disabled={!canConfirmDraftPromote}
                      onClick={() => void handleConfirmDraftPromotion()}
                      className="ledger-btn-secondary"
                    >
                      {promotingDraft
                        ? 'Turning on…'
                        : promoteNextStage === 'active'
                          ? 'Turn on for everyone'
                          : 'Turn on for pilot teams'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Read-only view for non-admins */}
            {!canManageModels ? (
              <FactList
                items={[
                  { label: 'Model ID', value: <span className="font-code">{selectedModel.modelId}</span> },
                  { label: 'Provider', value: formatProviderLabel(selectedModel.provider) },
                  { label: 'Tier', value: formatTierLabel(selectedModel.tier) },
                  { label: 'Who can use it', value: whoCanUseText(selectedModel) },
                  { label: 'Input per 1M tokens', value: formatModelRate(selectedModel.inputUsdPer1m) },
                  { label: 'Cached input per 1M', value: formatModelRate(selectedModel.cachedInputUsdPer1m) },
                  { label: 'Output per 1M tokens', value: formatModelRate(selectedModel.outputUsdPer1m) },
                  {
                    label: 'At 90% budget',
                    value: selectedModel.downgradeTargetModelId
                      ? (modelNameById.get(selectedModel.downgradeTargetModelId) ??
                        selectedModel.downgradeTargetModelId)
                      : 'No auto-downgrade',
                  },
                  {
                    label: 'Fallback on error',
                    value:
                      selectedModel.fallbackModelIds && selectedModel.fallbackModelIds.length > 0
                        ? selectedModel.fallbackModelIds
                            .map((id) => modelNameById.get(id) ?? id)
                            .join(' → ')
                        : 'None',
                  },
                ]}
              />
            ) : (
              /* Admin edit form */
              <form id="model-editor-form" onSubmit={handleSaveEdit} className="space-y-5">
                {formError ? (
                  <div
                    role="alert"
                    className="border-l-2 border-status-blocked pl-3 text-body text-status-blocked"
                  >
                    {formError}
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="model-name-input" className="ledger-label whitespace-normal">
                      Display name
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
                    <label htmlFor="model-tier-select" className="ledger-label whitespace-normal">
                      Tier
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

                {/* Pricing per 1M tokens */}
                <div className="space-y-3 border-t border-line pt-4">
                  <p className="text-body font-semibold text-ink">Pricing per 1M tokens (USD)</p>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label htmlFor="model-input-usd" className="ledger-label whitespace-normal">
                        Input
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
                      <label htmlFor="model-output-usd" className="ledger-label whitespace-normal">
                        Output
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
                      <label htmlFor="model-cached-usd" className="ledger-label whitespace-normal">
                        Cached input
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
                    </div>
                    <div>
                      <label htmlFor="model-thinking-usd" className="ledger-label whitespace-normal">
                        Reasoning output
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
                    <div>
                      <label htmlFor="model-lc-threshold" className="ledger-label whitespace-normal">
                        Long-context threshold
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
                      <label htmlFor="model-lc-mult" className="ledger-label whitespace-normal">
                        Long-context multiplier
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
                  <p className="text-caption text-muted">
                    Sample cost for 100K input (50% cached) + 4K output:{' '}
                    <span className="font-mono-tabular font-medium text-ink">
                      {formatDisplayCurrency(sampleCost.costUsd, { decimals: 4 })}
                    </span>
                    .
                  </p>
                </div>

                {/* 90% low-budget auto-downgrade */}
                <div className="space-y-2 border-t border-line pt-4">
                  <label htmlFor="model-downgrade-target" className="ledger-label whitespace-normal">
                    Cheaper model at 90% budget
                  </label>
                  <select
                    id="model-downgrade-target"
                    value={downgradeTarget}
                    onChange={(e) => setDowngradeTarget(e.target.value)}
                    className="ledger-input"
                  >
                    <option value="">None (lowest-cost tier)</option>
                    {models
                      .filter((item) => item.modelId !== selectedModel.modelId)
                      .map((item) => (
                        <option key={item.modelId} value={item.modelId}>
                          {item.displayName} ({formatTierLabel(item.tier)})
                        </option>
                      ))}
                  </select>
                  <p className="text-caption text-muted">
                    When someone reaches 90% of a budget cap, requests switch to this model.
                  </p>
                </div>

                {/* Fallback chain on error */}
                <div
                  data-testid="model-fallback-chain-editor"
                  className="space-y-2.5 border-t border-line pt-4"
                >
                  <div>
                    <label
                      htmlFor="model-add-fallback-select"
                      className="text-body font-semibold text-ink"
                    >
                      Fallback models
                    </label>
                    <p className="mt-0.5 text-small text-muted">
                      Tried in order if this model returns an error. Slow responses are not
                      replaced.
                    </p>
                  </div>

                  {fallbackModelIds.length > 0 ? (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5 text-caption text-mid">
                        <span className="font-medium text-ink">{selectedModel.displayName}</span>
                        {fallbackModelIds.map((fbId) => (
                          <React.Fragment key={`chain-${fbId}`}>
                            <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" />
                            <span className="font-medium text-plot">
                              {modelNameById.get(fbId) ?? fbId}
                            </span>
                          </React.Fragment>
                        ))}
                      </div>

                      <ol className="divide-y divide-line rounded-lg border border-line bg-card">
                        {fallbackModelIds.map((fbId, idx) => (
                          <li
                            key={fbId}
                            data-testid={`fallback-model-item-${fbId}`}
                            className="flex items-center justify-between gap-2 px-3 py-2 text-small"
                          >
                            <span className="min-w-0 font-medium text-ink">
                              {idx + 1}. {modelNameById.get(fbId) ?? fbId}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                aria-label={`Move ${modelNameById.get(fbId) ?? fbId} up`}
                                disabled={idx === 0}
                                onClick={() => {
                                  setFallbackModelIds((prev) => {
                                    const next = [...prev];
                                    [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                                    return next;
                                  });
                                }}
                                className="grid size-7 place-items-center rounded border border-line text-mid hover:bg-well hover:text-ink disabled:opacity-35"
                              >
                                <ArrowUp className="size-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Move ${modelNameById.get(fbId) ?? fbId} down`}
                                disabled={idx === fallbackModelIds.length - 1}
                                onClick={() => {
                                  setFallbackModelIds((prev) => {
                                    const next = [...prev];
                                    [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
                                    return next;
                                  });
                                }}
                                className="grid size-7 place-items-center rounded border border-line text-mid hover:bg-well hover:text-ink disabled:opacity-35"
                              >
                                <ArrowDown className="size-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Remove ${modelNameById.get(fbId) ?? fbId}`}
                                onClick={() =>
                                  setFallbackModelIds((prev) => prev.filter((id) => id !== fbId))
                                }
                                className="grid size-7 place-items-center rounded border border-line text-muted hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                              >
                                <X className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </li>
                        ))}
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
                      className="ledger-input"
                    >
                      <option value="">Add a fallback model…</option>
                      {models
                        .filter(
                          (item) =>
                            item.modelId !== selectedModel.modelId &&
                            !fallbackModelIds.includes(item.modelId),
                        )
                        .map((item) => (
                          <option key={item.modelId} value={item.modelId}>
                            {item.displayName} ({formatTierLabel(item.tier)})
                          </option>
                        ))}
                    </select>
                  ) : null}
                </div>

                {/* Availability & deprecation */}
                <div className="space-y-3 border-t border-line pt-4">
                  {selectedLifecycle !== 'draft' ? (
                    <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
                      <input
                        id="model-enabled-checkbox"
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => setEnabled(e.target.checked)}
                        className="size-4 accent-plot"
                      />
                      <span>Turn this model on for users</span>
                    </label>
                  ) : null}

                  <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
                    <input
                      id="model-deprecated-checkbox"
                      data-testid="model-deprecated-checkbox"
                      type="checkbox"
                      checked={markDeprecated}
                      onChange={(e) => setMarkDeprecated(e.target.checked)}
                      className="size-4 accent-plot"
                    />
                    <span>Mark as deprecated with a migration note</span>
                  </label>

                  {markDeprecated ? (
                    <div className="space-y-3 pl-6">
                      <div>
                        <label
                          htmlFor="model-deprecation-notice"
                          className="ledger-label whitespace-normal"
                        >
                          Migration note
                        </label>
                        <input
                          id="model-deprecation-notice"
                          data-testid="model-deprecation-notice"
                          type="text"
                          maxLength={300}
                          placeholder="e.g. Retiring 1 March; switch to Gemini 4 Neon"
                          value={deprecationNotice}
                          onChange={(e) => setDeprecationNotice(e.target.value)}
                          className="ledger-input"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="model-replacement-select"
                          className="ledger-label whitespace-normal"
                        >
                          Recommended replacement
                        </label>
                        <select
                          id="model-replacement-select"
                          value={replacementModelId}
                          onChange={(e) => setReplacementModelId(e.target.value)}
                          className="ledger-input"
                        >
                          <option value="">None</option>
                          {models
                            .filter((item) => item.modelId !== selectedModel.modelId && item.enabled)
                            .map((item) => (
                              <option key={item.modelId} value={item.modelId}>
                                {item.displayName}
                              </option>
                            ))}
                        </select>
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* Danger remove action */}
                <div className="border-t border-line pt-4">
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(selectedModel)}
                    className="ledger-btn-danger"
                  >
                    Delete model
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : null}
      </SlideOverDrawer>

      {/* Guided Model Onboarding Wizard */}
      <ModelOnboardingWizard
        open={wizardOpen}
        onClose={() => onWizardOpenChange?.(false)}
        existingModels={models}
        teams={wizardTeams}
        onCreated={async () => {
          onWizardOpenChange?.(false);
          await loadCatalog(true);
        }}
      />

      {/* Delete confirmation dialog */}
      {deleteTarget ? (
        <Dialog
          title={`Delete ${deleteTarget.displayName}?`}
          busy={deleting}
          onClose={() => setDeleteTarget(null)}
          testId="delete-model-confirm-banner"
          footer={
            <>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                id="btn-confirm-delete-model"
                data-testid="btn-confirm-delete-model"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="ledger-btn-danger"
              >
                {deleting ? 'Deleting…' : 'Delete model'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This removes <strong className="text-ink">{deleteTarget.displayName}</strong> from the
            catalog, removes its gateway route, and stops it from appearing in workstation configs.
          </p>
        </Dialog>
      ) : null}

      {/* Downgrade target conflict dialog */}
      {forceDisableConflict ? (
        <Dialog
          title={`${forceDisableConflict.model.displayName} is used at 90% budget`}
          busy={busyModelId === forceDisableConflict.model.modelId}
          onClose={() => setForceDisableConflict(null)}
          testId="downgrade-target-conflict-banner"
          footer={
            <>
              <button
                type="button"
                onClick={() => setForceDisableConflict(null)}
                className="ledger-btn-secondary"
              >
                Keep on
              </button>
              <button
                type="button"
                disabled={busyModelId === forceDisableConflict.model.modelId}
                onClick={() => void handleToggleEnabled(forceDisableConflict.model, true)}
                className="ledger-btn-danger"
              >
                Turn off anyway
              </button>
            </>
          }
        >
          <p className="text-body text-mid">{forceDisableConflict.message}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
