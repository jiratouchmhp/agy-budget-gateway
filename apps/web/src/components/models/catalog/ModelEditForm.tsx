import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { computeCostBreakdown, type ModelCatalogEntry, type ModelLifecycleStatus, type ModelTier } from '@agy/shared';
import { ArrowRightLeft, CircleDollarSign, Power, Tag } from 'lucide-react';
import { updateModel } from '../../../api/client';
import { cn } from '../../../utils/cn';
import { formatDisplayCurrency, formatTierLabel } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { colorFor } from '../../ui/colors';
import { Legend, SplitBar } from '../../ui/Bars';
import { DrawerSection } from './DrawerSection';
import { FallbackEditor } from './FallbackEditor';
import { lifecycleOf } from './modelText';

const TIERS: readonly ModelTier[] = ['flash_lite', 'flash', 'pro', 'frontier'];
const cents = (usd: number) => formatDisplayCurrency(usd, { decimals: 4 });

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

/** Everything about a model that an administrator can change. */
export function ModelEditForm({
  model,
  models,
  onSaving,
  onSaved,
  onDelete,
}: {
  model: ModelCatalogEntry;
  models: readonly ModelCatalogEntry[];
  onSaving: (saving: boolean) => void;
  onSaved: () => Promise<void>;
  onDelete: () => void;
}) {
  const { pushToast } = useToast();
  const lifecycle = lifecycleOf(model);
  const [form, setForm] = useState({
    displayName: model.displayName,
    tier: model.tier,
    enabled: model.enabled,
    input: String(model.inputUsdPer1m),
    output: String(model.outputUsdPer1m),
    cached: String(model.cachedInputUsdPer1m),
    thinking: String(model.thinkingOutputUsdPer1m),
    longFrom: String(model.longContextThreshold),
    longTimes: String(model.longContextMultiplier),
    cheaper: model.downgradeTargetModelId ?? '',
    deprecated: lifecycle === 'deprecated',
    notice: model.deprecationNotice ?? '',
    replacement: model.replacementModelId ?? '',
  });
  const [fallbacks, setFallbacks] = useState<string[]>((model.fallbackModelIds ?? []).filter((id) => id !== model.modelId));
  const [error, setError] = useState<string | null>(null);
  const set = (change: Partial<typeof form>) => setForm((f) => ({ ...f, ...change }));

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

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    onSaving(true);
    try {
      const next: ModelLifecycleStatus = form.deprecated
        ? 'deprecated'
        : lifecycle === 'draft' || lifecycle === 'pilot'
          ? lifecycle
          : 'active';
      await updateModel(model.modelId, {
        displayName: form.displayName.trim(),
        tier: form.tier,
        enabled: lifecycle === 'draft' && !form.deprecated ? model.enabled : form.enabled,
        inputUsdPer1m: Number(form.input),
        outputUsdPer1m: Number(form.output),
        cachedInputUsdPer1m: Number(form.cached),
        thinkingOutputUsdPer1m: Number(form.thinking),
        longContextThreshold: Math.round(Number(form.longFrom) || 1_000_000),
        longContextMultiplier: Math.max(1, Number(form.longTimes) || 1),
        downgradeTargetModelId: form.cheaper.trim() || null,
        fallbackModelIds: fallbacks.length > 0 ? fallbacks : null,
        lifecycleStatus: next,
        deprecationNotice: form.deprecated ? form.notice.trim() || null : null,
        replacementModelId: form.deprecated ? form.replacement.trim() || null : null,
      });
      pushToast({
        variant: 'success',
        title: `Saved ${form.displayName.trim() || model.displayName}`,
        description: 'Prices and fallbacks take effect within 15 seconds.',
      });
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the model.');
    } finally {
      onSaving(false);
    }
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
  const others = models.filter((m) => m.modelId !== model.modelId);

  return (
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
            <select id="model-tier-select" value={form.tier} onChange={(e) => set({ tier: e.target.value as ModelTier })} className="ledger-input">
              {TIERS.map((t) => (
                <option key={t} value={t}>
                  {formatTierLabel(t)}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </DrawerSection>

      <DrawerSection
        icon={CircleDollarSign}
        title="Price for 1M tokens, in US dollars"
        info="These prices decide what every request costs in this console. The bar shows a request with 100,000 input tokens, half of them cached, and 4,000 output tokens."
      >
        <div className="grid grid-cols-2 gap-4">
          {price('model-input-usd', 'Input', 'input')}
          {price('model-output-usd', 'Output', 'output')}
          {price('model-cached-usd', 'Cached input', 'cached')}
          {price('model-thinking-usd', 'Reasoning', 'thinking')}
          <Field id="model-lc-threshold" label="Long prompt from (tokens)">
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
          <Field id="model-lc-mult" label="Long prompt price, times">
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
        </div>
        <div className="mt-4 rounded-xl bg-paper p-3.5">
          <p className="mb-2 flex items-baseline justify-between gap-2 text-small text-mid">
            A sample request costs
            <b className="font-mono-tabular text-body font-semibold text-ink">{cents(sample.costUsd)}</b>
          </p>
          <SplitBar parts={parts} label="Sample request" />
          <Legend className="mt-2.5" items={parts} />
        </div>
      </DrawerSection>

      <DrawerSection
        icon={ArrowRightLeft}
        title="On a low budget"
        info="When somebody comes close to a cap, their requests move to this model. Guardrails sets from which percentage."
      >
        <Field id="model-downgrade-target" label="Cheaper model">
          <select id="model-downgrade-target" value={form.cheaper} onChange={(e) => set({ cheaper: e.target.value })} className="ledger-input">
            <option value="">None, stay on this model</option>
            {others.map((m) => (
              <option key={m.modelId} value={m.modelId}>
                {m.displayName} ({formatTierLabel(m.tier)})
              </option>
            ))}
          </select>
        </Field>
      </DrawerSection>

      <FallbackEditor model={model} models={models} value={fallbacks} onChange={setFallbacks} />

      <DrawerSection icon={Power} title="Availability">
        <div className="space-y-3">
          {lifecycle !== 'draft' ? (
            <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
              <input id="model-enabled-checkbox" type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="size-4 accent-plot" />
              People can use this model
            </label>
          ) : null}
          <label className="flex cursor-pointer items-center gap-2.5 text-body text-ink">
            <input
              id="model-deprecated-checkbox"
              data-testid="model-deprecated-checkbox"
              type="checkbox"
              checked={form.deprecated}
              onChange={(e) => set({ deprecated: e.target.checked })}
              className="size-4 accent-plot"
            />
            Deprecated, with a note for people
          </label>
          {form.deprecated ? (
            <div className={cn('anim-fade space-y-3 sm:pl-6')}>
              <Field id="model-deprecation-notice" label="Note">
                <input
                  id="model-deprecation-notice"
                  data-testid="model-deprecation-notice"
                  type="text"
                  maxLength={300}
                  placeholder="Retires on 1 March, use Gemini 4 Neon"
                  value={form.notice}
                  onChange={(e) => set({ notice: e.target.value })}
                  className="ledger-input"
                />
              </Field>
              <Field id="model-replacement-select" label="Use instead">
                <select id="model-replacement-select" value={form.replacement} onChange={(e) => set({ replacement: e.target.value })} className="ledger-input">
                  <option value="">None</option>
                  {others
                    .filter((m) => m.enabled)
                    .map((m) => (
                      <option key={m.modelId} value={m.modelId}>
                        {m.displayName}
                      </option>
                    ))}
                </select>
              </Field>
            </div>
          ) : null}
        </div>
      </DrawerSection>

      <button type="button" onClick={onDelete} className="ledger-btn-danger">
        Delete model
      </button>
    </form>
  );
}
