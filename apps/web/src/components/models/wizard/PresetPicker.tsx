import { RefreshCw, Search, Sparkles } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ModelGardenEnablementStatus, ModelGardenPreset } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatModelRate, formatProviderLabel, pluralize } from '../../../utils/format';
import { ModelVendorIcon } from '../../icons/BrandIcons';
import { Card } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { Skeleton, linkClass } from '../../ui/Page';
import type { Tone } from '../../ui/tones';
import { buildDynamicPublisherFilters } from '../ModelGardenBrowser';
import { isInCatalog, matchesPresetFamily, matchesPresetSearch, suggestUniqueAlias } from './logic';
import { PickMark, pickable } from './parts';
import type { PresetFamilyKey } from './types';
import type { ModelWizard } from './useModelWizard';

const INITIAL_SHOWN = 24;

function presetEnablementChip(
  status?: ModelGardenEnablementStatus,
): { label: string; tone: Tone } | null {
  switch (status) {
    case 'ready_1p':
      return { label: 'Ready (1P)', tone: 'blue' };
    case 'enabled':
      return { label: 'Enabled', tone: 'good' };
    case 'needs_data_sharing':
      return { label: 'Needs data sharing', tone: 'warn' };
    case 'needs_eula':
      return { label: 'Needs EULA', tone: 'warn' };
    case 'needs_partner_service':
      return { label: 'Needs enablement', tone: 'warn' };
    default:
      return null;
  }
}

function PresetCard({
  preset,
  selected,
  taken,
  suggestedAlias,
  highest,
  onSelect,
}: {
  preset: ModelGardenPreset;
  selected: boolean;
  taken: boolean;
  suggestedAlias: string;
  /** Highest output price in the list, for the length of the bar. */
  highest: number;
  onSelect: () => void;
}) {
  const share = highest > 0 ? (100 * preset.outputUsdPer1m) / highest : 0;
  const enableChip = presetEnablementChip(preset.gcpEnablementStatus);
  const locations =
    preset.supportedLocations && preset.supportedLocations.length > 0
      ? preset.supportedLocations
      : [preset.defaultLocation || 'global'];

  return (
    <button
      type="button"
      aria-pressed={selected}
      data-testid={`preset-chip-${preset.modelId}`}
      title={taken ? `Already in the catalog. Adds it a second time as ${suggestedAlias}.` : preset.description}
      onClick={onSelect}
      className={cn('flex min-w-0 flex-col p-2.5', pickable(selected))}
    >
      <span className="flex w-full items-center gap-2.5">
        <VendorMark
          provider={preset.provider !== 'vertex_partner' ? preset.provider : (preset.publisher ?? preset.provider)}
          size={32}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-small font-semibold text-secondary-ink">{preset.displayName}</span>
          <span className="block truncate text-caption text-muted">
            {formatProviderLabel(preset.provider !== 'vertex_partner' ? preset.provider : (preset.publisher ?? preset.provider))}
          </span>
        </span>
        {enableChip ? (
          <Chip tone={enableChip.tone}>{enableChip.label}</Chip>
        ) : preset.isLiveDiscovered ? (
          <Chip tone="good">Live</Chip>
        ) : null}
        {taken ? <Chip>In catalog</Chip> : null}
        <PickMark selected={selected} />
      </span>
      <span className="mt-2 flex w-full flex-wrap items-center gap-1">
        {locations.slice(0, 3).map((loc) => (
          <span
            key={loc}
            className="rounded bg-well px-1.5 py-0.5 font-mono-tabular text-caption text-mid"
          >
            {loc}
          </span>
        ))}
        {locations.length > 3 ? (
          <span className="font-mono-tabular text-caption text-muted">+{locations.length - 3}</span>
        ) : null}
      </span>
      <span className="mt-2 flex w-full items-center gap-2.5">
        <span aria-hidden="true" className="h-1.5 min-w-6 flex-1 overflow-hidden rounded-full bg-well">
          <span
            style={{ width: `${Math.max(share, 1.5)}%` }}
            className="anim-grow-x block h-full rounded-full bg-viz-1 transition-[width] duration-300"
          />
        </span>
        <span className="shrink-0 font-mono-tabular text-caption text-mid">
          {formatModelRate(preset.inputUsdPer1m)} in, {formatModelRate(preset.outputUsdPer1m)} out
        </span>
      </span>
    </button>
  );
}

/** Models that Vertex AI offers. Picking one fills in the rest of the step and the prices. */
export function PresetPicker({ wizard }: { wizard: ModelWizard }) {
  const { form, sources, existingModels, choosePreset, pickedTwice } = wizard;
  const { presets, discovering, discoveryStatus, discoveryMessage, discover } = sources;
  const [search, setSearch] = useState('');
  const [family, setFamily] = useState<PresetFamilyKey>('all');
  const [showAll, setShowAll] = useState(false);

  const dynamicFamilies = useMemo(() => buildDynamicPublisherFilters(presets), [presets]);
  const activeFamily =
    family === 'all' || dynamicFamilies.some((f) => f.key === family) ? family : 'all';

  const allMatches = useMemo(
    () => presets.filter((p) => matchesPresetFamily(p, activeFamily) && matchesPresetSearch(p, search)),
    [presets, activeFamily, search],
  );
  const shown = useMemo(
    () => (showAll ? allMatches : allMatches.slice(0, INITIAL_SHOWN)),
    [allMatches, showAll],
  );
  const highest = useMemo(() => Math.max(0, ...presets.map((p) => p.outputUsdPer1m)), [presets]);

  return (
    <Card
      icon={Sparkles}
      title="Select a Model Garden model"
      finding="Prices are per 1M tokens. Bars compare output pricing."
      info={
        <>
          Picking a model fills in its address and prices. You can change them after.
          {discoveryMessage ? <span className="mt-2 block break-words">{discoveryMessage}</span> : null}
        </>
      }
      action={
        discoveryStatus ? (
          <Chip tone={discoveryStatus === 'live' ? 'good' : 'plain'}>
            {discoveryStatus === 'live' ? 'Live' : 'Built-in list'}
          </Chip>
        ) : null
      }
    >
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <input
            type="text"
            aria-label="Search models"
            data-testid="model-garden-preset-search"
            placeholder="Search models"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="ledger-input pl-8"
          />
        </div>
        <button
          type="button"
          data-testid="btn-discover-model-garden"
          disabled={discovering}
          onClick={() => void discover(form.vertexProject, form.vertexLocation, true, true)}
          className="ledger-btn-secondary"
        >
          <RefreshCw
            className={cn('size-3.5', discovering && 'animate-spin')}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          {discovering ? 'Discovering…' : 'Refresh models'}
        </button>
      </div>
      <div role="group" aria-label="Model publisher" className="no-scrollbar mt-2.5 flex min-w-0 gap-1.5 overflow-x-auto p-px">
        <button
          type="button"
          aria-pressed={activeFamily === 'all'}
          onClick={() => setFamily('all')}
          className={cn(
            'inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-full border px-2.5 text-small font-medium transition-colors focus-visible:-outline-offset-2 sm:min-h-[30px]',
            activeFamily === 'all'
              ? 'border-plot bg-accent-subtle text-plot'
              : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
          )}
        >
          All
          <span className="font-mono-tabular text-caption opacity-80">{presets.length}</span>
        </button>
        {dynamicFamilies.map((fam) => (
          <button
            key={fam.key}
            type="button"
            aria-pressed={activeFamily === fam.key}
            onClick={() => setFamily(fam.key)}
            className={cn(
              'inline-flex min-h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-full border px-2.5 text-small font-medium transition-colors focus-visible:-outline-offset-2 sm:min-h-[30px]',
              activeFamily === fam.key
                ? 'border-plot bg-accent-subtle text-plot'
                : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            <ModelVendorIcon provider={fam.provider} size={13} />
            {fam.label}
            <span className="font-mono-tabular text-caption opacity-80">{fam.count}</span>
          </button>
        ))}
      </div>

      {shown.length > 0 ? (
        <>
          <div
            data-testid="model-garden-preset-list"
            className="mt-3 -mr-2 grid max-h-[272px] grid-cols-1 gap-2 overflow-y-auto p-px pr-2 sm:grid-cols-2"
          >
            {shown.map((preset) => {
              const taken = isInCatalog(preset.modelId, existingModels);
              const suggestedAlias = taken ? suggestUniqueAlias(preset.modelId, existingModels) : preset.modelId;
              return (
                <PresetCard
                  key={preset.modelId}
                  preset={preset}
                  taken={taken}
                  suggestedAlias={suggestedAlias}
                  selected={form.modelId.trim() === preset.modelId || (taken && pickedTwice === preset.modelId)}
                  highest={highest}
                  onSelect={() => choosePreset(preset)}
                />
              );
            })}
          </div>
          {allMatches.length > INITIAL_SHOWN ? (
            <div className="mt-2.5 flex items-center justify-between gap-2 text-caption text-muted">
              <span>
                Showing {shown.length} of {pluralize(allMatches.length, 'model')}
              </span>
              <button
                type="button"
                data-testid="btn-toggle-all-presets"
                onClick={() => setShowAll((v) => !v)}
                className={cn(linkClass, 'text-caption')}
              >
                {showAll ? 'Show fewer' : `Show all ${allMatches.length}`}
              </button>
            </div>
          ) : (
            <p className="mt-2 text-caption text-muted">{pluralize(allMatches.length, 'model')}</p>
          )}
        </>
      ) : discovering ? (
        <div role="status" aria-label="Loading models" className="mt-3 grid gap-2 sm:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[78px] rounded-xl" />
          ))}
        </div>
      ) : (
        <p className="mt-3 rounded-xl border border-dashed border-line-strong bg-paper px-3 py-5 text-center text-small text-mid">
          No matching models. Enter details manually below.
        </p>
      )}
    </Card>
  );
}
