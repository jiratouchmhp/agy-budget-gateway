import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelCatalogEntry,
  ModelLiveTestResponse,
  ModelProvider,
  ModelTier,
  UserRole,
} from '@agy/shared';
import { computeCostBreakdown } from '@agy/shared';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Edit3,
  Play,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  createModel,
  deleteModel,
  getModels,
  testModelLive,
  updateModel,
} from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { ModelVendorIcon } from '../components/icons/BrandIcons';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import {
  BudgetDecisionTag,
  ModelArmorVerdictTag,
  StatusTag,
} from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatLatency,
  formatModelRate,
  formatProviderLabel,
  formatTierLabel,
  formatTokens,
} from '../utils/format';

type ProviderFilter = 'all' | ModelProvider;

const DEFAULT_TEST_PROMPT = 'Reply with OK and your model name in one short sentence.';

interface ModelsPageProps {
  userRole?: UserRole | null;
}

export function ModelsPage({ userRole = null }: ModelsPageProps) {
  const canManageModels = !userRole || userRole === 'org_admin';
  const { pushToast } = useToast();
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [providerFilter, setProviderFilter] = useState<ProviderFilter>('all');
  const [busyModelId, setBusyModelId] = useState<string | null>(null);

  // Create / Edit drawer state
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null);
  const [editingModelId, setEditingModelId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [provider, setProvider] = useState<ModelProvider>('anthropic');
  const [tier, setTier] = useState<ModelTier>('frontier');
  const [enabled, setEnabled] = useState(true);
  const [inputUsd, setInputUsd] = useState('2.00');
  const [outputUsd, setOutputUsd] = useState('10.00');
  const [cachedUsd, setCachedUsd] = useState('0.10');
  const [thinkingUsd, setThinkingUsd] = useState('10.00');
  const [longThreshold, setLongThreshold] = useState('1000000');
  const [longMultiplier, setLongMultiplier] = useState('1.0');
  const [downgradeTarget, setDowngradeTarget] = useState('gemini-4-hydrogen');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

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

  const loadModels = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const list = await getModels();
      setModels(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load model catalog');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadModels(false);
  }, [loadModels]);

  function openCreateDrawer() {
    if (!canManageModels) return;
    setEditorMode('create');
    setEditingModelId('');
    setDisplayName('');
    setProvider('anthropic');
    setTier('frontier');
    setEnabled(true);
    setInputUsd('2.00');
    setOutputUsd('10.00');
    setCachedUsd('0.10');
    setThinkingUsd('10.00');
    setLongThreshold('1000000');
    setLongMultiplier('1.0');
    setDowngradeTarget('gemini-4-hydrogen');
    setFormError(null);
  }

  function openEditDrawer(m: ModelCatalogEntry) {
    if (!canManageModels) return;
    setEditorMode('edit');
    setEditingModelId(m.modelId);
    setDisplayName(m.displayName);
    setProvider(m.provider);
    setTier(m.tier);
    setEnabled(m.enabled);
    setInputUsd(String(m.inputUsdPer1m));
    setOutputUsd(String(m.outputUsdPer1m));
    setCachedUsd(String(m.cachedInputUsdPer1m));
    setThinkingUsd(String(m.thinkingOutputUsdPer1m));
    setLongThreshold(String(m.longContextThreshold));
    setLongMultiplier(String(m.longContextMultiplier));
    setDowngradeTarget(m.downgradeTargetModelId ?? '');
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
      await loadModels(true);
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
      await loadModels(true);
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

  async function handleSaveModel(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSaving(true);
    try {
      const payload = {
        displayName: displayName.trim(),
        provider,
        tier,
        enabled,
        inputUsdPer1m: Number(inputUsd),
        outputUsdPer1m: Number(outputUsd),
        cachedInputUsdPer1m: Number(cachedUsd),
        thinkingOutputUsdPer1m: Number(thinkingUsd),
        longContextThreshold: Math.round(Number(longThreshold) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
        downgradeTargetModelId: downgradeTarget.trim() || null,
      };

      if (editorMode === 'create') {
        await createModel({
          modelId: editingModelId.trim(),
          ...payload,
        });
        pushToast({
          variant: 'success',
          title: `Added ${payload.displayName}`,
          description: 'Model synced live to Gateway Redis billing & MDM config.',
        });
      } else if (editorMode === 'edit') {
        await updateModel(editingModelId, payload);
        pushToast({
          variant: 'success',
          title: `Updated pricing for ${payload.displayName}`,
          description: 'New micro-USD rates synced to Gateway Redis immediately.',
        });
      }
      setEditorMode(null);
      await loadModels(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save model');
    } finally {
      setSaving(false);
    }
  }

  const filteredModels = useMemo(() => {
    if (providerFilter === 'all') return models;
    return models.filter((m) => m.provider === providerFilter);
  }, [models, providerFilter]);

  const sampleCost = useMemo(() => {
    return computeCostBreakdown({
      modelId: editingModelId || 'preview',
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
  }, [editingModelId, inputUsd, outputUsd, cachedUsd, thinkingUsd, longThreshold, longMultiplier]);

  if (loading && models.length === 0) return <LoadingLedger rows={7} />;
  if (error && models.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadModels(false)} />;
  }

  const firstPartyModels = models.filter((m) => m.provider === 'google');
  const firstPartyEnabled = firstPartyModels.filter((m) => m.enabled).length;
  const thirdPartyModels = models.filter((m) => m.provider !== 'google');
  const thirdPartyEnabled = thirdPartyModels.filter((m) => m.enabled).length;

  return (
    <div className="space-y-5" data-testid="models-page">
      {/* Executive Catalog Summary Strip */}
      <section
        aria-label="Model catalog summary"
        className="ledger-surface grid grid-cols-1 divide-y divide-border md:grid-cols-3 md:divide-x md:divide-y-0"
      >
        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              1P Gemini 4 Models
            </span>
            <StatusTag label="GOOGLE 1P" tone="healthy" mono />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink-primary">
              {firstPartyEnabled}
            </span>
            <span className="font-mono-tabular text-xs text-ink-muted">
              / {firstPartyModels.length} enabled
            </span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-ink-muted">
            Hydrogen, Neon, Carbon &amp; Argon native Vertex AI endpoints
          </p>
        </div>

        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              3P Partner Models
            </span>
            <StatusTag label="MODEL GARDEN" tone="cobalt" mono />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="font-mono-tabular text-2xl font-semibold tracking-tight text-ink-primary">
              {thirdPartyModels.length}
            </span>
            <span className="font-mono-tabular text-xs text-ink-muted">
              available · {thirdPartyEnabled} enabled
            </span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-ink-muted">
            Anthropic Claude 5.x, OpenAI GPT-6.x &amp; xAI Grok partner catalog
          </p>
        </div>

        <div className="flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-[0.06em] text-ink-muted uppercase">
              Gateway Enforcement Sync
            </span>
            <StatusTag label="SYNCED LIVE" tone="healthy" mono />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-status-healthy" />
            <span className="text-sm font-semibold text-ink-primary">
              Synced live to Gateway Redis
            </span>
          </div>
          <p className="mt-1.5 text-[11.5px] text-ink-muted">
            Pricing, toggles &amp; 90% fallback targets propagate via{' '}
            <code className="font-mono-tabular text-ink-secondary">agy:model:*</code> (15s TTL)
          </p>
        </div>
      </section>

      {/* Filter & Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Filter by provider"
          className="inline-flex flex-wrap rounded-lg border border-border bg-surface-subtle p-0.5"
        >
          {(['all', 'google', 'anthropic', 'openai', 'xai'] as ProviderFilter[]).map((p) => (
            <button
              key={p}
              type="button"
              id={`models-filter-${p}`}
              onClick={() => setProviderFilter(p)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                providerFilter === p
                  ? 'bg-surface text-ink-primary shadow-[0_1px_2px_rgba(24,24,27,0.06)]'
                  : 'text-ink-secondary hover:text-ink-primary'
              }`}
            >
              {p === 'all' ? `All Providers (${models.length})` : formatProviderLabel(p)}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {!canManageModels ? (
            <span data-testid="models-readonly-notice">
              <StatusTag label="Read-only · Org Admin required to edit" tone="neutral" />
            </span>
          ) : null}
          <button
            type="button"
            id="models-refresh-btn"
            onClick={() => void loadModels(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          {canManageModels ? (
            <button
              type="button"
              id="btn-add-model"
              data-testid="btn-add-model"
              onClick={openCreateDrawer}
              className="ledger-btn-primary"
            >
              <Plus className="h-3.5 w-3.5" />
              Add Model
            </button>
          ) : null}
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
              <p className="mt-0.5 text-ink-secondary">{forceDisableConflict.message}</p>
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
              <p className="mt-0.5 text-ink-secondary">
                Removes this endpoint from the Control Plane catalog, deletes its live Gateway Redis
                hash, and excludes it from generated MDM configurations.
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

      {/* Pricing Ledger Table */}
      <section className="ledger-surface overflow-hidden">
        {filteredModels.length === 0 ? (
          <EmptyState
            title="No models for selected provider"
            description="Add a new Vertex AI Model Garden endpoint or switch the provider filter."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Model</th>
                  <th className="ledger-th">Provider / Tier</th>
                  <th className="ledger-th text-center">Enabled</th>
                  <th className="ledger-th text-right">Input / 1M</th>
                  <th className="ledger-th text-right">Output / 1M</th>
                  <th className="ledger-th text-right">Cached / 1M</th>
                  <th className="ledger-th text-right">Long Ctx</th>
                  <th className="ledger-th">90% Downgrade</th>
                  {canManageModels ? (
                    <th className="ledger-th text-right">Actions</th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredModels.map((m) => (
                  <tr
                    key={m.modelId}
                    data-testid={`model-row-${m.modelId}`}
                    className={`transition-colors hover:bg-surface-hover ${
                      !m.enabled ? 'opacity-65' : ''
                    }`}
                  >
                    <td className="px-3.5 py-3">
                      <div className="flex items-center gap-2.5">
                        <ModelVendorIcon modelId={m.modelId} provider={m.provider} size={15} withChip />
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-semibold text-ink-primary">{m.displayName}</p>
                            {m.servedByGateway === true ? (
                              <StatusTag label="ROUTED" tone="healthy" mono />
                            ) : m.servedByGateway === false ? (
                              <span
                                title="Not currently exposed by LiteLLM /v1/models — uncomment its entry in gateway/config.yaml and redeploy the gateway before enabling."
                              >
                                <StatusTag label="NEEDS GATEWAY ROUTE" tone="alert" mono />
                              </span>
                            ) : null}
                          </div>
                          <p className="font-mono-tabular text-[11px] text-ink-muted">{m.modelId}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-3.5 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <StatusTag
                          label={m.provider === 'google' ? '1P' : '3P'}
                          tone={m.provider === 'google' ? 'healthy' : 'cobalt'}
                          mono
                        />
                        <span className="text-ink-secondary">
                          {formatProviderLabel(m.provider)}
                        </span>
                        <span className="text-border-strong">·</span>
                        <span className="text-ink-muted">{formatTierLabel(m.tier)}</span>
                      </div>
                    </td>
                    <td className="px-3.5 py-3 text-center">
                      {canManageModels ? (
                        <button
                          type="button"
                          id={`toggle-model-${m.modelId}`}
                          data-testid={`toggle-model-${m.modelId}`}
                          role="switch"
                          aria-checked={m.enabled}
                          disabled={busyModelId === m.modelId}
                          onClick={() => void handleToggleEnabled(m)}
                          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                            m.enabled
                              ? 'border-accent bg-accent'
                              : 'border-border-strong bg-surface-subtle'
                          }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                              m.enabled ? 'translate-x-4.5' : 'translate-x-0.5'
                            }`}
                          />
                        </button>
                      ) : (
                        <StatusTag
                          label={m.enabled ? 'Enabled' : 'Disabled'}
                          tone={m.enabled ? 'healthy' : 'neutral'}
                        />
                      )}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-medium text-ink-primary whitespace-nowrap">
                      {formatModelRate(m.inputUsdPer1m)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-medium text-ink-primary whitespace-nowrap">
                      {formatModelRate(m.outputUsdPer1m)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-medium text-status-healthy whitespace-nowrap">
                      {formatModelRate(m.cachedInputUsdPer1m)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary whitespace-nowrap">
                      {m.longContextMultiplier > 1
                        ? `>${Math.round(m.longContextThreshold / 1000)}K ×${m.longContextMultiplier.toFixed(1)}`
                        : m.longContextThreshold >= 1_000_000
                          ? '1M · 1.0×'
                          : '1.0×'}
                    </td>
                    <td className="px-3.5 py-3 font-mono-tabular text-[11.5px] whitespace-nowrap">
                      {m.downgradeTargetModelId ? (
                        <span className="inline-flex items-center gap-1 text-status-downgraded">
                          <ArrowRight className="h-3 w-3 shrink-0" />
                          {m.downgradeTargetModelId}
                        </span>
                      ) : (
                        <span className="text-ink-muted">Economy floor</span>
                      )}
                    </td>
                    {canManageModels ? (
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            id={`test-model-${m.modelId}`}
                            data-testid={`test-model-${m.modelId}`}
                            disabled={!m.enabled}
                            title={
                              m.enabled
                                ? `Run live Vertex AI gateway probe for ${m.displayName}`
                                : 'Enable model to run a live probe'
                            }
                            onClick={() => openLiveTestDrawer(m)}
                            className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px] text-accent"
                          >
                            <Play className="h-3 w-3" />
                            Test Live
                          </button>
                          <button
                            type="button"
                            id={`edit-model-${m.modelId}`}
                            data-testid={`edit-model-${m.modelId}`}
                            onClick={() => openEditDrawer(m)}
                            className="ledger-btn-secondary h-7 px-2.5 py-0 text-[11.5px]"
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
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border bg-surface text-ink-muted transition-colors hover:border-status-blocked-border hover:bg-status-blocked-bg hover:text-status-blocked"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Live Model Probe Drawer */}
      <SlideOverDrawer
        open={testingModel !== null}
        onClose={() => setTestingModel(null)}
        title={testingModel ? `Live Model Probe — ${testingModel.displayName}` : 'Live Model Probe'}
        subtitle={
          testingModel
            ? `POST /api/v1/models/${testingModel.modelId}/test · Ephemeral 5m key revoked automatically`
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
            <div className="space-y-3 rounded-lg border border-border bg-surface-subtle/40 p-4">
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
                <div className="pt-5 text-xs text-ink-muted">
                  Catalog rates:{' '}
                  <span className="font-mono-tabular font-medium text-ink-primary">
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
                className="space-y-3 rounded-lg border border-border bg-surface p-5 text-xs"
              >
                <div className="flex items-center gap-2.5 text-ink-primary">
                  <RefreshCw className="h-4 w-4 animate-spin text-accent" />
                  <span className="font-semibold">
                    Executing live probe for {testingModel.modelId}…
                  </span>
                </div>
                <p className="text-ink-muted">
                  Minting 5-minute virtual key, invoking LiteLLM Gateway → Vertex AI, enforcing
                  5-scope Redis budgets &amp; Model Armor SDP, and revoking ephemeral key on completion.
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
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle/50 px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusTag
                      label={
                        testResult.executionMode === 'live_gateway'
                          ? 'LIVE VERTEX AI GATEWAY'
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
                    <Shield className="h-3.5 w-3.5 text-ink-muted" />
                    <ModelArmorVerdictTag verdict={testResult.modelArmorVerdict} />
                  </div>
                </div>

                {/* Metrics 4-Up Grid */}
                <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface sm:grid-cols-4 sm:divide-x sm:divide-y-0">
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                      Served Model
                    </span>
                    <p className="mt-1 truncate font-mono-tabular text-xs font-semibold text-ink-primary">
                      {testResult.servedModel}
                    </p>
                    {testResult.servedModel !== testResult.requestedModel ? (
                      <span className="font-mono-tabular text-[10px] text-status-downgraded">
                        from {testResult.requestedModel}
                      </span>
                    ) : null}
                  </div>
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                      Latency
                    </span>
                    <p className="mt-1 flex items-center gap-1 font-mono-tabular text-xs font-semibold text-ink-primary">
                      <Clock className="h-3 w-3 text-accent" />
                      {formatLatency(testResult.latencyMs)}
                    </p>
                  </div>
                  <div className="p-3">
                    <span className="block text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                      Tokens
                    </span>
                    <p className="mt-1 font-mono-tabular text-xs font-semibold text-ink-primary">
                      {formatTokens(testResult.usage.inputTokens)} in /{' '}
                      {formatTokens(testResult.usage.outputTokens)} out
                    </p>
                    {testResult.usage.cachedInputTokens > 0 ||
                    testResult.usage.thinkingTokens > 0 ? (
                      <span className="font-mono-tabular text-[10px] text-ink-muted">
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
                    <span className="block text-[10.5px] font-semibold tracking-wider text-ink-muted uppercase">
                      Settled Cost
                    </span>
                    <p className="mt-1 font-mono-tabular text-xs font-semibold text-ink-primary">
                      {formatCurrency(testResult.usage.estimatedUsd, 4)}
                    </p>
                    <span className="font-mono-tabular text-[10px] text-ink-muted">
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

                {/* Response Text or Error */}
                <div>
                  <p className="mb-1.5 text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                    {testResult.ok ? 'Vertex AI Response Output' : 'Gateway Error Response'}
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

      {/* Model Editor Slide-Over Drawer */}
      <SlideOverDrawer
        open={editorMode !== null}
        onClose={() => setEditorMode(null)}
        title={
          editorMode === 'create'
            ? 'Add Vertex AI Model Garden Endpoint'
            : `Edit Pricing — ${displayName}`
        }
        subtitle="Rates are stored in USD per 1M tokens and synced immediately to Gateway Redis."
        testId="model-editor-drawer"
        footer={
          <>
            <button
              type="button"
              id="model-editor-cancel"
              onClick={() => setEditorMode(null)}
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
              {saving ? 'Saving…' : editorMode === 'create' ? 'Create Model' : 'Save Pricing'}
            </button>
          </>
        }
      >
        <form id="model-editor-form" onSubmit={handleSaveModel} className="space-y-4">
          {formError ? (
            <div
              role="alert"
              className="rounded-md border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {formError}
            </div>
          ) : null}

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="model-id-input" className="ledger-label">
                Model ID
              </label>
              <input
                id="model-id-input"
                data-testid="model-id-input"
                type="text"
                required
                disabled={editorMode === 'edit'}
                placeholder="e.g. claude-fable-5-2"
                value={editingModelId}
                onChange={(e) => setEditingModelId(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="model-name-input" className="ledger-label">
                Display Name
              </label>
              <input
                id="model-name-input"
                data-testid="model-name-input"
                type="text"
                required
                placeholder="Claude Fable 5.2"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="model-provider-select" className="ledger-label">
                Provider
              </label>
              <select
                id="model-provider-select"
                value={provider}
                onChange={(e) => setProvider(e.target.value as ModelProvider)}
                className="ledger-input"
              >
                <option value="google">Google (1P Vertex)</option>
                <option value="anthropic">Anthropic (3P Model Garden)</option>
                <option value="openai">OpenAI (3P Model Garden)</option>
                <option value="xai">xAI (3P Model Garden)</option>
              </select>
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

          <div className="grid grid-cols-1 items-start gap-4 border-t border-border pt-4 sm:grid-cols-2">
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
                .filter((item) => item.modelId !== editingModelId)
                .map((item) => (
                  <option key={item.modelId} value={item.modelId}>
                    {item.modelId} ({item.displayName})
                  </option>
                ))}
            </select>
          </div>

          <label className="flex items-center gap-2.5 pt-1 text-xs font-medium text-ink-primary">
            <input
              id="model-enabled-checkbox"
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-accent"
            />
            Publish model to Gateway Redis &amp; Antigravity MDM catalog
          </label>

          {/* Live Sample Cost Estimator */}
          <div className="rounded-lg border border-border bg-surface-subtle/70 p-3.5 text-xs">
            <p className="font-semibold text-ink-primary">Live Pricing Verification</p>
            <p className="mt-0.5 text-[11px] text-ink-muted">
              100K input (50% cached) + 4K output tokens:
            </p>
            <div className="mt-2 flex items-center justify-between font-mono-tabular">
              <span className="text-ink-secondary">Estimated Charge</span>
              <span className="font-semibold text-ink-primary">
                {formatCurrency(sampleCost.costUsd, 4)} ({sampleCost.costMicroUsd.toLocaleString()}{' '}
                µUSD)
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between font-mono-tabular">
              <span className="text-ink-secondary">Prompt Cache Savings</span>
              <span className="font-semibold text-status-healthy">
                {formatCurrency(sampleCost.cacheSavingsUsd, 4)}
              </span>
            </div>
          </div>
        </form>
      </SlideOverDrawer>
    </div>
  );
}
