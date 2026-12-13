import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelCatalogEntry, ModelProvider, ModelTier } from '@agy/shared';
import { computeCostBreakdown } from '@agy/shared';
import { ArrowRight, Edit3, Plus, RefreshCw, Save } from 'lucide-react';
import { createModel, getModels, updateModel } from '../api/client';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { SlideOverDrawer } from '../components/SlideOverDrawer';
import { StatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import {
  formatCurrency,
  formatProviderLabel,
  formatTierLabel,
} from '../utils/format';

type ProviderFilter = 'all' | ModelProvider;

export function ModelsPage() {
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
  const [provider, setProvider] = useState<ModelProvider>('google');
  const [tier, setTier] = useState<ModelTier>('pro');
  const [enabled, setEnabled] = useState(true);
  const [inputUsd, setInputUsd] = useState('2.00');
  const [outputUsd, setOutputUsd] = useState('12.00');
  const [cachedUsd, setCachedUsd] = useState('0.20');
  const [thinkingUsd, setThinkingUsd] = useState('12.00');
  const [longThreshold, setLongThreshold] = useState('200000');
  const [longMultiplier, setLongMultiplier] = useState('1.0');
  const [downgradeTarget, setDowngradeTarget] = useState('gemini-3.8-flash');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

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
    setEditorMode('create');
    setEditingModelId('');
    setDisplayName('');
    setProvider('anthropic');
    setTier('pro');
    setEnabled(true);
    setInputUsd('3.00');
    setOutputUsd('15.00');
    setCachedUsd('0.30');
    setThinkingUsd('15.00');
    setLongThreshold('200000');
    setLongMultiplier('1.0');
    setDowngradeTarget('gemini-3.8-flash');
    setFormError(null);
  }

  function openEditDrawer(m: ModelCatalogEntry) {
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

  async function handleToggleEnabled(m: ModelCatalogEntry) {
    setBusyModelId(m.modelId);
    try {
      await updateModel(m.modelId, { enabled: !m.enabled });
      pushToast({
        variant: 'success',
        title: `${m.displayName} ${!m.enabled ? 'enabled' : 'disabled'}`,
        description: 'Gateway catalog and generated MDM admin_settings.json updated immediately.',
      });
      await loadModels(true);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Toggle failed',
        description: err instanceof Error ? err.message : 'Unable to update model',
      });
    } finally {
      setBusyModelId(null);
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
        longContextThreshold: Math.round(Number(longThreshold) || 200_000),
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
          description: 'Model Garden endpoint is now live in gateway billing & MDM config.',
        });
      } else if (editorMode === 'edit') {
        await updateModel(editingModelId, payload);
        pushToast({
          variant: 'success',
          title: `Updated pricing for ${payload.displayName}`,
          description: 'New micro-USD rates take effect on the very next gateway request.',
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
        longContextThreshold: Number(longThreshold) || 200_000,
        longContextMultiplier: Math.max(1, Number(longMultiplier) || 1),
      },
    });
  }, [editingModelId, inputUsd, outputUsd, cachedUsd, thinkingUsd, longThreshold, longMultiplier]);

  if (loading && models.length === 0) return <LoadingLedger rows={7} />;
  if (error && models.length === 0) {
    return <ErrorBanner message={error} onRetry={() => void loadModels(false)} />;
  }

  const enabledCount = models.filter((m) => m.enabled).length;
  const firstPartyCount = models.filter((m) => m.provider === 'google').length;

  return (
    <div className="space-y-5" data-testid="models-page">
      {/* Summary & Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="Filter by provider"
            className="inline-flex rounded-lg border border-border bg-surface-subtle p-0.5"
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
                {p === 'all' ? 'All Providers' : formatProviderLabel(p)}
              </button>
            ))}
          </div>

          <span className="font-mono-tabular text-xs text-ink-muted">
            {enabledCount}/{models.length} enabled · {firstPartyCount} 1P Google
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            id="models-refresh-btn"
            onClick={() => void loadModels(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            id="btn-add-model"
            data-testid="btn-add-model"
            onClick={openCreateDrawer}
            className="ledger-btn-primary"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Model Garden Model
          </button>
        </div>
      </div>

      {/* Subtle Propagation Info Strip */}
      <div className="rounded-lg border border-border bg-surface-subtle/60 px-4 py-2.5 text-xs text-ink-secondary">
        <strong className="font-semibold text-ink-primary">Live Catalog Coupling:</strong> Enabling,
        disabling, or repricing models here immediately updates real-time micro-USD budget
        accounting in the Gateway and dynamically regenerates{' '}
        <code className="font-mono-tabular text-ink-primary">admin_settings.json</code> under Ops
        &amp; Guardrails.
      </div>

      {/* Pricing Ledger Table */}
      <section className="ledger-surface overflow-hidden">
        {filteredModels.length === 0 ? (
          <EmptyState
            title="No models for selected provider"
            description="Add a new Vertex AI Model Garden endpoint or switch the provider filter."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[960px] border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="ledger-th">Model</th>
                  <th className="ledger-th">Provider / Tier</th>
                  <th className="ledger-th text-center">Enabled</th>
                  <th className="ledger-th text-right">Input / 1M</th>
                  <th className="ledger-th text-right">Output / 1M</th>
                  <th className="ledger-th text-right">Cached / 1M</th>
                  <th className="ledger-th text-right">Long Ctx</th>
                  <th className="ledger-th">90% Downgrade Target</th>
                  <th className="ledger-th text-right">Actions</th>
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
                      <p className="font-semibold text-ink-primary">{m.displayName}</p>
                      <p className="font-mono-tabular text-[11px] text-ink-muted">{m.modelId}</p>
                    </td>
                    <td className="px-3.5 py-3">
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
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-medium text-ink-primary">
                      {formatCurrency(m.inputUsdPer1m, 2)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-medium text-ink-primary">
                      {formatCurrency(m.outputUsdPer1m, 2)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-status-healthy">
                      {formatCurrency(m.cachedInputUsdPer1m, 2)}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular text-ink-secondary">
                      {m.longContextMultiplier > 1
                        ? `>${Math.round(m.longContextThreshold / 1000)}K ×${m.longContextMultiplier.toFixed(1)}`
                        : '1.0×'}
                    </td>
                    <td className="px-3.5 py-3 font-mono-tabular text-[11.5px]">
                      {m.downgradeTargetModelId ? (
                        <span className="inline-flex items-center gap-1 text-status-downgraded">
                          <ArrowRight className="h-3 w-3" />
                          {m.downgradeTargetModelId}
                        </span>
                      ) : (
                        <span className="text-ink-muted">Economy floor</span>
                      )}
                    </td>
                    <td className="px-3.5 py-3 text-right">
                      <button
                        type="button"
                        id={`edit-model-${m.modelId}`}
                        data-testid={`edit-model-${m.modelId}`}
                        onClick={() => openEditDrawer(m)}
                        className="ledger-btn-secondary px-2.5 py-1 text-[11.5px]"
                      >
                        <Edit3 className="h-3 w-3" />
                        Edit Rates
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Model Editor Slide-Over Drawer */}
      <SlideOverDrawer
        open={editorMode !== null}
        onClose={() => setEditorMode(null)}
        title={
          editorMode === 'create'
            ? 'Add Vertex AI Model Garden Endpoint'
            : `Edit Pricing — ${displayName}`
        }
        subtitle="Rates are stored in USD per 1M tokens and converted to integer micro-USD in Redis/SQL."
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="model-id-input" className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Model ID
              </label>
              <input
                id="model-id-input"
                data-testid="model-id-input"
                type="text"
                required
                disabled={editorMode === 'edit'}
                placeholder="e.g. claude-haiku-5-0"
                value={editingModelId}
                onChange={(e) => setEditingModelId(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>

            <div>
              <label htmlFor="model-name-input" className="mb-1.5 block text-xs font-medium text-ink-secondary">
                Display Name
              </label>
              <input
                id="model-name-input"
                data-testid="model-name-input"
                type="text"
                required
                placeholder="Claude Haiku 5.0"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="ledger-input"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="model-provider-select" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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
              <label htmlFor="model-tier-select" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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

          <div className="grid grid-cols-2 gap-3 border-t border-border pt-4">
            <div>
              <label htmlFor="model-input-usd" className="mb-1 block text-xs font-medium text-ink-secondary">
                Input USD / 1M
              </label>
              <input
                id="model-input-usd"
                data-testid="model-input-usd"
                type="number"
                step="0.01"
                min="0"
                required
                value={inputUsd}
                onChange={(e) => setInputUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="model-output-usd" className="mb-1 block text-xs font-medium text-ink-secondary">
                Output USD / 1M
              </label>
              <input
                id="model-output-usd"
                data-testid="model-output-usd"
                type="number"
                step="0.01"
                min="0"
                required
                value={outputUsd}
                onChange={(e) => setOutputUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="model-cached-usd" className="mb-1 block text-xs font-medium text-ink-secondary">
                Cached Input USD / 1M
              </label>
              <input
                id="model-cached-usd"
                type="number"
                step="0.01"
                min="0"
                required
                value={cachedUsd}
                onChange={(e) => setCachedUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div>
              <label htmlFor="model-thinking-usd" className="mb-1 block text-xs font-medium text-ink-secondary">
                Thinking Output USD / 1M
              </label>
              <input
                id="model-thinking-usd"
                type="number"
                step="0.01"
                min="0"
                required
                value={thinkingUsd}
                onChange={(e) => setThinkingUsd(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="model-lc-threshold" className="mb-1 block text-xs font-medium text-ink-secondary">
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
              <label htmlFor="model-lc-mult" className="mb-1 block text-xs font-medium text-ink-secondary">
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
            <label htmlFor="model-downgrade-target" className="mb-1.5 block text-xs font-medium text-ink-secondary">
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
            Publish model to Antigravity MDM catalog &amp; allow gateway routing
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
