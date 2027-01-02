import { useEffect, useState } from 'react';
import {
  isModelSelectableForRouting,
  pickCheapestEconomyModel,
  type ModelCatalogEntry,
} from '@agy/shared';
import { createRateCard, getModels } from '../../api/client';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { SearchableSelect } from '../ui/SearchableSelect';

function formatDiscountedRate(baseUsd: number, discountFraction: number): string {
  return (baseUsd * (1 - discountFraction)).toFixed(4).replace(/\.?0+$/, '');
}

/** Records a negotiated price for a model. The model list loads when the dialog opens. */
export function AddRateCardDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { pushToast } = useToast();
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(true);
  const [modelId, setModelId] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(() => new Date().toISOString().slice(0, 10));
  const [discountPct, setDiscountPct] = useState('15');
  const [inputUsd, setInputUsd] = useState('1.50');
  const [outputUsd, setOutputUsd] = useState('7.50');
  const [cachedInputUsd, setCachedInputUsd] = useState('0.15');
  const [thinkingOutputUsd, setThinkingOutputUsd] = useState('7.50');
  const [pricingCategory, setPricingCategory] = useState('Committed');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getModels()
      .then((list) => {
        if (!active) return;
        const nonDrafts = list.filter((m) => (m.lifecycleStatus ?? 'active') !== 'draft');
        setModels(nonDrafts);
        const preferred =
          nonDrafts.find((m) => isModelSelectableForRouting(m)) ??
          pickCheapestEconomyModel(nonDrafts) ??
          nonDrafts[0];
        if (preferred) {
          setModelId(preferred.modelId);
          const disc = 0.15;
          setInputUsd(formatDiscountedRate(preferred.inputUsdPer1m, disc));
          setOutputUsd(formatDiscountedRate(preferred.outputUsdPer1m, disc));
          setCachedInputUsd(formatDiscountedRate(preferred.cachedInputUsdPer1m, disc));
          setThinkingOutputUsd(formatDiscountedRate(preferred.thinkingOutputUsdPer1m, disc));
        }
      })
      .catch(() => {
        // Handled cleanly by disabled submit when catalog is unavailable.
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function applyDiscountForModel(nextModelId: string, nextDiscountStr: string) {
    const entry = models.find((m) => m.modelId === nextModelId);
    if (!entry) return;
    const disc = Math.max(0, Math.min(100, Number(nextDiscountStr) || 0)) / 100;
    setInputUsd(formatDiscountedRate(entry.inputUsdPer1m, disc));
    setOutputUsd(formatDiscountedRate(entry.outputUsdPer1m, disc));
    setCachedInputUsd(formatDiscountedRate(entry.cachedInputUsdPer1m, disc));
    setThinkingOutputUsd(formatDiscountedRate(entry.thinkingOutputUsdPer1m, disc));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const targetId = modelId || models[0]?.modelId || '';
    if (!targetId) {
      setError('Select a model from the catalog.');
      return;
    }
    const inRate = Number(inputUsd);
    const outRate = Number(outputUsd);
    const cachedRate = Number(cachedInputUsd);
    const thinkingRate = Number(thinkingOutputUsd);
    const disc = Number(discountPct);
    if (
      !Number.isFinite(inRate) ||
      !Number.isFinite(outRate) ||
      !Number.isFinite(cachedRate) ||
      !Number.isFinite(thinkingRate) ||
      inRate < 0 ||
      outRate < 0 ||
      cachedRate < 0 ||
      thinkingRate < 0
    ) {
      setError('Enter valid non-negative rates per 1M tokens.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await createRateCard({
        modelId: targetId,
        effectiveFrom,
        inputUsdPer1m: inRate,
        outputUsdPer1m: outRate,
        cachedInputUsdPer1m: cachedRate,
        thinkingOutputUsdPer1m: thinkingRate,
        contractedDiscountPct: Number.isFinite(disc) ? Math.max(0, Math.min(100, disc)) : 0,
        pricingCategory,
        note: note.trim() || null,
      });
      const label = models.find((m) => m.modelId === targetId)?.displayName ?? targetId;
      pushToast({
        variant: 'success',
        title: `Rate card saved for ${label}`,
        description: `Effective from ${effectiveFrom}.`,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save rate card.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="Add contracted rate card"
      testId="add-rate-card-dialog"
      busy={saving}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={saving} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            form="add-rate-card-form"
            data-testid="btn-save-rate-card"
            disabled={saving || loadingModels || models.length === 0}
            className="ledger-btn-primary"
          >
            {saving ? 'Saving…' : 'Save rate card'}
          </button>
        </>
      }
    >
      <form id="add-rate-card-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rc-model" className="ledger-label">
              Model
            </label>
            <SearchableSelect
              id="rc-model"
              testId="rc-model"
              ariaLabel="Model"
              value={modelId || models[0]?.modelId || ''}
              disabled={models.length === 0}
              placeholder={loadingModels ? 'Loading models...' : 'No models available'}
              searchPlaceholder="Search models..."
              onChange={(nextId) => {
                setModelId(nextId);
                applyDiscountForModel(nextId, discountPct);
              }}
              options={models.map((m) => {
                const tags: string[] = [];
                if (!m.enabled) tags.push('Disabled');
                if (m.lifecycleStatus === 'deprecated') tags.push('Deprecated');
                if (m.lifecycleStatus === 'pilot') tags.push('Pilot');
                const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
                return {
                  value: m.modelId,
                  label: `${m.displayName}${suffix}`,
                  searchText: `${m.modelId} ${m.provider}`,
                };
              })}
            />
          </div>
          <div>
            <label htmlFor="rc-effective-from" className="ledger-label">
              Effective from
            </label>
            <input
              id="rc-effective-from"
              type="date"
              required
              value={effectiveFrom}
              onChange={(e) => setEffectiveFrom(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label htmlFor="rc-discount" className="ledger-label">
              Discount (%)
            </label>
            <input
              id="rc-discount"
              data-testid="rc-discount"
              type="number"
              min="0"
              max="100"
              step="1"
              value={discountPct}
              onChange={(e) => {
                setDiscountPct(e.target.value);
                applyDiscountForModel(modelId || models[0]?.modelId || '', e.target.value);
              }}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="rc-input-usd" className="ledger-label">
              Input (USD / 1M)
            </label>
            <input
              id="rc-input-usd"
              type="number"
              min="0"
              step="any"
              required
              value={inputUsd}
              onChange={(e) => setInputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="rc-output-usd" className="ledger-label">
              Output (USD / 1M)
            </label>
            <input
              id="rc-output-usd"
              type="number"
              min="0"
              step="any"
              required
              value={outputUsd}
              onChange={(e) => setOutputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label htmlFor="rc-cached-usd" className="ledger-label">
              Cached input (USD / 1M)
            </label>
            <input
              id="rc-cached-usd"
              data-testid="rc-cached-usd"
              type="number"
              min="0"
              step="any"
              required
              value={cachedInputUsd}
              onChange={(e) => setCachedInputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="rc-thinking-usd" className="ledger-label">
              Reasoning output (USD / 1M)
            </label>
            <input
              id="rc-thinking-usd"
              data-testid="rc-thinking-usd"
              type="number"
              min="0"
              step="any"
              required
              value={thinkingOutputUsd}
              onChange={(e) => setThinkingOutputUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rc-category" className="ledger-label">
              Pricing category
            </label>
            <select
              id="rc-category"
              value={pricingCategory}
              onChange={(e) => setPricingCategory(e.target.value)}
              className="ledger-input"
            >
              <option value="Committed">Committed</option>
              <option value="Standard">Standard</option>
              <option value="Dynamic">Dynamic</option>
            </select>
          </div>
          <div>
            <label htmlFor="rc-note" className="ledger-label">
              Contract note
            </label>
            <input
              id="rc-note"
              type="text"
              placeholder="Enterprise agreement"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="ledger-input"
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
}
