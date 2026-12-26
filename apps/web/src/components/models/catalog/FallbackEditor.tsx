import { ArrowDown, ArrowRight, ArrowUp, Route, X } from 'lucide-react';
import { Fragment } from 'react';
import { isModelSelectableForRouting, type ModelCatalogEntry } from '@agy/shared';
import { formatTierLabel } from '../../../utils/format';
import { VendorMark } from '../../ui/Face';
import { DrawerSection } from './DrawerSection';

const iconButton =
  'grid size-10 place-items-center rounded-lg border border-line text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-35 sm:size-7';

/** Which models take over after an error, in order. */
export function FallbackEditor({
  model,
  models,
  value,
  onChange,
}: {
  model: ModelCatalogEntry;
  models: readonly ModelCatalogEntry[];
  value: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const byId = new Map(models.map((m) => [m.modelId, m]));
  const nameOf = (id: string) => byId.get(id)?.displayName ?? id;
  const move = (from: number, to: number) => {
    const next = [...value];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  return (
    <DrawerSection
      icon={Route}
      title="Error failover chain"
      info="Tried in order when this model returns an error or rate limit. Slow responses do not trigger failover."
      testId="model-fallback-chain-editor"
    >
      {value.length > 0 ? (
        <>
          <p className="mb-2.5 flex flex-wrap items-center gap-1.5 text-caption text-mid">
            <span className="font-medium text-ink">{model.displayName}</span>
            {value.map((id) => (
              <Fragment key={id}>
                <ArrowRight className="size-3 shrink-0 text-muted" aria-hidden="true" />
                <span className="font-medium text-plot">{nameOf(id)}</span>
              </Fragment>
            ))}
          </p>
          <ol className="mb-2.5 divide-y divide-line rounded-xl border border-line bg-card">
            {value.map((id, i) => (
              <li key={id} data-testid={`fallback-model-item-${id}`} className="flex items-center gap-2 px-3 py-2 text-small">
                <span className="w-4 font-mono-tabular text-muted">{i + 1}</span>
                <VendorMark provider={byId.get(id)?.provider ?? 'custom_openai'} size={24} />
                <span className="min-w-0 flex-1 font-medium text-ink">{nameOf(id)}</span>
                <button type="button" aria-label={`Move ${nameOf(id)} up`} disabled={i === 0} onClick={() => move(i, i - 1)} className={iconButton}>
                  <ArrowUp className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={`Move ${nameOf(id)} down`}
                  disabled={i === value.length - 1}
                  onClick={() => move(i, i + 1)}
                  className={iconButton}
                >
                  <ArrowDown className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${nameOf(id)}`}
                  onClick={() => onChange(value.filter((x) => x !== id))}
                  className={`${iconButton} hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad`}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {value.length < 16 ? (
        <select
          id="model-add-fallback-select"
          data-testid="model-add-fallback-select"
          aria-label="Add a failover model"
          value=""
          onChange={(e) => {
            if (e.target.value && !value.includes(e.target.value)) onChange([...value, e.target.value]);
          }}
          className="ledger-input"
        >
          <option value="">{value.length === 0 ? 'Select a failover model…' : 'Add another failover model…'}</option>
          {models
            .filter((m) => m.modelId !== model.modelId && !value.includes(m.modelId) && isModelSelectableForRouting(m))
            .map((m) => (
              <option key={m.modelId} value={m.modelId}>
                {m.displayName} ({formatTierLabel(m.tier)})
              </option>
            ))}
        </select>
      ) : null}
    </DrawerSection>
  );
}
