import { ArrowRight, BarChart3, CircleDollarSign, Gauge, Receipt, TrendingDown } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ModelCatalogEntry, ModelProvider } from '@agy/shared';
import { computeCostBreakdown, isModelConnectionComplete, isModelSelectableForRouting } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatDisplayCurrency, formatModelRate, formatTierLabel, pluralize } from '../../../utils/format';
import { ModelVendorIcon } from '../../icons/BrandIcons';
import { BarList, Legend, SplitBar, type BarItem } from '../../ui/Bars';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { Segmented } from '../../ui/KpiTabs';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { priceOf } from './logic';
import { Field, StepTitle } from './parts';
import type { WizardForm } from './types';
import type { ModelWizard } from './useModelWizard';

type PriceKind = 'input' | 'cached' | 'output';

const INPUT_COLOR = 'var(--viz-1)';
const CACHED_COLOR = 'var(--heat-2)';
const OUTPUT_COLOR = 'var(--viz-2)';
const THINKING_COLOR = 'var(--viz-3)';

const PRICES: ReadonlyArray<{
  key: 'inputUsd' | 'cachedUsd' | 'outputUsd' | 'thinkingUsd';
  id: string;
  label: string;
  color: string;
}> = [
  { key: 'inputUsd', id: 'wiz-input-usd', label: 'Input', color: INPUT_COLOR },
  { key: 'cachedUsd', id: 'wiz-cached-usd', label: 'Cached input', color: CACHED_COLOR },
  { key: 'outputUsd', id: 'wiz-output-usd', label: 'Output', color: OUTPUT_COLOR },
  { key: 'thinkingUsd', id: 'wiz-thinking-usd', label: 'Reasoning', color: THINKING_COLOR },
];

const KINDS: Record<
  PriceKind,
  { label: string; word: string; typed: keyof WizardForm & `${string}Usd`; of: (m: ModelCatalogEntry) => number }
> = {
  input: { label: 'Input', word: 'Input', typed: 'inputUsd', of: (m) => m.inputUsdPer1m },
  cached: { label: 'Cached', word: 'Cached input', typed: 'cachedUsd', of: (m) => m.cachedInputUsdPer1m },
  output: { label: 'Output', word: 'Output', typed: 'outputUsd', of: (m) => m.outputUsdPer1m },
};

const NUMBER_BOX =
  'ledger-input font-mono-tabular [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

function Logo({ provider }: { provider: ModelProvider }) {
  return (
    <span className="grid place-items-center">
      <ModelVendorIcon provider={provider} size={14} />
    </span>
  );
}

const NEW_ID = '\u0000new';
/** Models shown next to the new one: the closest in price. */
const NEIGHBORS = 6;

/** The typed price between the models of the catalog that cost about the same. */
function PriceComparison({ wizard }: { wizard: ModelWizard }) {
  const { form, existingModels } = wizard;
  const [kind, setKind] = useState<PriceKind>('output');
  const { typed, of, word } = KINDS[kind];
  const price = priceOf(form[typed]);
  const others = useMemo(
    () => existingModels.filter((m) => isModelConnectionComplete(m)),
    [existingModels],
  );

  if (others.length === 0) return null;

  const cheaper = others.filter((m) => of(m) < price).length;
  const dearer = others.filter((m) => of(m) > price).length;
  const finding =
    cheaper === others.length
      ? `${word} costs **more than every active model**.`
      : dearer === others.length
        ? `${word} costs **less than every active model**.`
        : `${word} costs **more than ${cheaper} of ${others.length}** active models.`;

  const closest = [...others].sort((a, b) => Math.abs(of(a) - price) - Math.abs(of(b) - price)).slice(0, NEIGHBORS);
  const items: BarItem[] = [
    ...closest.map((m) => ({
      id: m.modelId,
      label: m.displayName,
      value: of(m),
      display: formatModelRate(of(m)),
      icon: <Logo provider={m.provider} />,
      color: 'var(--viz-0)',
    })),
    {
      id: NEW_ID,
      label: `${form.displayName.trim() || 'This model'} (new)`,
      value: price,
      display: formatModelRate(price),
      icon: <Logo provider={form.provider} />,
      color: INPUT_COLOR,
    },
  ].sort((a, b) => a.value - b.value || Number(b.id === NEW_ID) - Number(a.id === NEW_ID));

  return (
    <Card
      icon={BarChart3}
      title="Catalog price comparison"
      finding={finding}
      testId="model-wizard-price-comparison"
      className="[--i:1]"
    >
      <Segmented
        label="Price to compare"
        options={(Object.keys(KINDS) as PriceKind[]).map((id) => ({ id, label: KINDS[id].label }))}
        value={kind}
        onChange={setKind}
        className="mb-4 self-start"
      />
      <BarList label={`${word} price per 1M tokens`} items={items} />
      {others.length > NEIGHBORS ? (
        <p className="mt-3 text-caption text-muted">
          The {NEIGHBORS} closest of {pluralize(others.length, 'model')}.
        </p>
      ) : null}
    </Card>
  );
}

/** What one typical request costs at the typed prices. */
function SampleRequest({ wizard }: { wizard: ModelWizard }) {
  const { form, external } = wizard;
  const cost = computeCostBreakdown({
    modelId: form.modelId.trim() || 'candidate',
    inputTokens: 100_000,
    cachedTokens: 50_000,
    outputTokens: 4_000,
    thinkingTokens: 0,
    pricingEntry: {
      inputUsdPer1m: priceOf(form.inputUsd),
      outputUsdPer1m: priceOf(form.outputUsd),
      cachedInputUsdPer1m: priceOf(form.cachedUsd),
      thinkingOutputUsdPer1m: priceOf(form.thinkingUsd),
      longContextThreshold: Math.max(0, Math.round(Number(form.longThreshold) || 1_000_000)),
      longContextMultiplier: Math.max(1, Number(form.longMultiplier) || 1),
    },
  });
  const parts = [
    { id: 'input', label: 'New input', value: cost.inputCostUsd, color: INPUT_COLOR },
    { id: 'cached', label: 'Cached input', value: cost.cachedInputCostUsd, color: CACHED_COLOR },
    { id: 'output', label: 'Output', value: cost.outputCostUsd, color: OUTPUT_COLOR },
  ].map((p) => ({ ...p, display: formatDisplayCurrency(p.value, { decimals: 4 }) }));
  return (
    <Card
      icon={Receipt}
      title="Sample request estimate"
      info="100,000 input tokens (50% cached) and 4,000 output tokens."
      testId="model-wizard-cost-estimator"
      className="[--i:2]"
      action={
        <Chip tone={external ? 'warn' : 'plain'}>{external ? 'Estimated (external billing)' : 'Google Cloud billing'}</Chip>
      }
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono-tabular text-display font-semibold tracking-[-0.025em] text-secondary-ink">
          {formatDisplayCurrency(cost.costUsd, { decimals: 4 })}
        </span>
        {cost.cacheSavingsUsd > 0 ? (
          <Chip tone="good" icon={TrendingDown}>
            {formatDisplayCurrency(cost.cacheSavingsUsd, { decimals: 4 })} saved by the cache
          </Chip>
        ) : null}
      </div>
      <SplitBar label="Cost of one request" parts={parts} className="mt-3" />
      <Legend items={parts} className="mt-2.5" />
    </Card>
  );
}

function CheaperModel({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm, existingModels } = wizard;
  const own = form.modelId.trim();
  const candidates = useMemo(() => {
    const rank = (m: ModelCatalogEntry) => (m.tier === 'flash' || m.tier === 'flash_lite' ? 0 : 1);
    return existingModels
      .filter((m) => m.modelId !== own && isModelSelectableForRouting(m))
      .sort((a, b) => rank(a) - rank(b) || a.displayName.localeCompare(b.displayName));
  }, [existingModels, own]);
  const target = candidates.find((m) => m.modelId === form.downgradeTarget);
  return (
    <Card
      icon={Gauge}
      title="Downgrade and long-context pricing"
      className="[--i:3]"
      info="At 90% of a budget cap, requests automatically route to the fallback model until the budget resets. Some providers apply a multiplier for long-context prompts; leave at 1 if not applicable."
    >
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-xl bg-paper p-3">
        <VendorMark provider={form.provider} size={30} />
        <span className="flex items-center gap-1.5 text-caption font-semibold text-mid">
          at 90% budget cap
          <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </span>
        {target ? (
          <span key={target.modelId} className="anim-fade flex min-w-0 items-center gap-2">
            <VendorMark provider={target.provider} size={30} />
            <span className="min-w-0 truncate text-small font-semibold text-ink">{target.displayName}</span>
          </span>
        ) : (
          <span className="flex items-center gap-2 text-small font-semibold text-ink">
            <IconTile icon={TrendingDown} tone="plain" size="sm" />
            Lowest-cost active model
          </span>
        )}
      </div>
      <div className="grid grid-cols-1 gap-x-4 gap-y-3.5 sm:grid-cols-2">
        <Field id="wiz-downgrade-target" label="Fallback model" className="sm:col-span-2">
          <SearchableSelect
            id="wiz-downgrade-target"
            testId="wiz-downgrade-target"
            ariaLabel="Fallback model"
            value={form.downgradeTarget}
            onChange={(downgradeTarget) => setForm({ downgradeTarget })}
            searchPlaceholder="Search models..."
            options={[
              { value: '', label: 'None selected' },
              ...candidates.map((m) => ({
                value: m.modelId,
                label: `${m.displayName} (${formatTierLabel(m.tier)}${m.enabled ? '' : ', off'})`,
                searchText: `${m.modelId} ${m.provider}`,
              })),
            ]}
          />
        </Field>
        <Field id="wiz-long-threshold" label="Long-context threshold (tokens)">
          <input
            id="wiz-long-threshold"
            type="number"
            step="1000"
            min="0"
            max="10000000"
            value={form.longThreshold}
            onChange={(e) => setForm({ longThreshold: e.target.value })}
            className={NUMBER_BOX}
          />
        </Field>
        <Field id="wiz-long-multiplier" label="Long-context price multiplier">
          <input
            id="wiz-long-multiplier"
            type="number"
            step="0.1"
            min="1"
            max="20"
            value={form.longMultiplier}
            onChange={(e) => setForm({ longMultiplier: e.target.value })}
            className={NUMBER_BOX}
          />
        </Field>
      </div>
    </Card>
  );
}

/** Step 3: prices, and what happens near the end of a budget. */
export function PriceStep({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm } = wizard;
  return (
    <div data-testid="model-wizard-panel-3" className="space-y-4">
      <StepTitle title="Pricing and budget controls" />
      <Card
        icon={CircleDollarSign}
        title="Pricing per 1M tokens"
        info="In USD. Spend, budgets, and chargeback apply these rates once the model is enabled."
      >
        <div className="grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
          {PRICES.map((p) => (
            <div key={p.key} className="min-w-0">
              <label htmlFor={p.id} className="mb-1.5 flex h-4 items-center gap-1.5 text-caption font-medium text-mid">
                <span
                  aria-hidden="true"
                  style={{ background: p.color }}
                  className="size-[9px] shrink-0 rounded-[3px]"
                />
                {p.label}
              </label>
              <div className="relative">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-3 grid place-items-center text-small text-muted"
                >
                  $
                </span>
                <input
                  id={p.id}
                  data-testid={p.id}
                  type="number"
                  step="0.001"
                  min="0"
                  max="10000"
                  value={form[p.key]}
                  onChange={(e) => setForm({ [p.key]: e.target.value })}
                  className={cn(NUMBER_BOX, 'pl-6')}
                />
              </div>
            </div>
          ))}
        </div>
      </Card>
      <PriceComparison wizard={wizard} />
      <SampleRequest wizard={wizard} />
      <CheaperModel wizard={wizard} />
    </div>
  );
}
