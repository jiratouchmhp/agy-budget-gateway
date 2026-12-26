import {
  EFFORT_LABELS,
  EFFORT_LEVELS,
  normalizeEffortLevels,
  resolveModelEffortLevels,
  type EffortLevel,
  type ModelCatalogEntry,
} from '@agy/shared';
import { Check, SlidersHorizontal } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { Chip } from '../../ui/Chip';
import { DrawerSection } from './DrawerSection';

export type EffortMode = 'auto' | 'off' | 'custom';

export interface EffortSelectionState {
  mode: EffortMode;
  customLevels: EffortLevel[];
}

const DEFAULT_CUSTOM_FALLBACK: EffortLevel[] = ['low', 'medium', 'high'];

const MODE_OPTIONS: ReadonlyArray<{ id: EffortMode; label: string; testId: string }> = [
  { id: 'auto', label: 'Auto (recommended)', testId: 'effort-mode-auto' },
  { id: 'off', label: 'Off', testId: 'effort-mode-off' },
  { id: 'custom', label: 'Custom', testId: 'effort-mode-custom' },
];

/** Maps a stored catalog `effortLevels` override (`null` | `[]` | custom array) to UI state. */
export function effortStateFromModel(
  effortLevels: readonly EffortLevel[] | null | undefined,
  autoDetected: readonly EffortLevel[],
): EffortSelectionState {
  const seed = autoDetected.length > 0 ? [...autoDetected] : [...DEFAULT_CUSTOM_FALLBACK];
  if (effortLevels == null) {
    return { mode: 'auto', customLevels: seed };
  }
  const normalized = normalizeEffortLevels(effortLevels) ?? [];
  if (normalized.length === 0) {
    return { mode: 'off', customLevels: seed };
  }
  return { mode: 'custom', customLevels: normalized };
}

/** Converts UI state back into the `UpdateModelCatalogInput['effortLevels']` payload value. */
export function effortPayloadFromState(state: EffortSelectionState): EffortLevel[] | null {
  if (state.mode === 'auto') return null;
  if (state.mode === 'off') return [];
  return normalizeEffortLevels(state.customLevels) ?? [];
}

/** Toggles one effort level in or out while maintaining canonical ascending order. */
export function toggleCustomEffortLevel(
  current: readonly EffortLevel[],
  level: EffortLevel,
): EffortLevel[] {
  const next = current.includes(level)
    ? current.filter((item) => item !== level)
    : [...current, level];
  return normalizeEffortLevels(next) ?? [];
}

/** Formats effort levels into a crisp badge label such as `"Low · Medium · High · XHigh"` or `"Off"`. */
export function formatEffortLevelsSummary(levels: readonly EffortLevel[]): string {
  if (levels.length === 0) return 'Off';
  return levels.map((level) => EFFORT_LABELS[level]).join(' · ');
}

/** Resolves effective effort levels and display summary for read-only model drawers. */
export function effectiveEffortLevelsForDisplay(
  model: Pick<ModelCatalogEntry, 'modelId' | 'provider' | 'tier' | 'effortLevels'>,
): { mode: EffortMode; levels: EffortLevel[]; summary: string } {
  const mode: EffortMode =
    model.effortLevels == null ? 'auto' : model.effortLevels.length === 0 ? 'off' : 'custom';
  const levels = resolveModelEffortLevels({
    modelId: model.modelId,
    provider: model.provider,
    tier: model.tier,
    effortLevels: model.effortLevels ?? null,
  });
  const formatted = formatEffortLevelsSummary(levels);
  return {
    mode,
    levels,
    summary: mode === 'auto' ? `Auto (${formatted})` : formatted,
  };
}

/** Reasoning effort picker inside the model settings drawer. */
export function ReasoningEffortSection({
  mode,
  customLevels,
  autoDetectedLevels,
  onModeChange,
  onCustomLevelsChange,
}: {
  mode: EffortMode;
  customLevels: readonly EffortLevel[];
  autoDetectedLevels: readonly EffortLevel[];
  onModeChange: (mode: EffortMode) => void;
  onCustomLevelsChange: (levels: EffortLevel[]) => void;
}) {
  const autoSummary = formatEffortLevelsSummary(autoDetectedLevels);
  const customSummary = formatEffortLevelsSummary(customLevels);

  return (
    <DrawerSection
      icon={SlidersHorizontal}
      title="Reasoning effort"
      info="Controls which effort levels appear in the editor model picker. Auto adapts to the model provider and tier."
      testId="model-reasoning-effort-section"
    >
      <div className="space-y-3">
        <div
          role="radiogroup"
          aria-label="Reasoning effort mode"
          className="grid grid-cols-1 gap-1 rounded-xl border border-line bg-paper p-1 sm:grid-cols-3"
        >
          {MODE_OPTIONS.map((opt) => {
            const selected = mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                id={opt.testId}
                data-testid={opt.testId}
                aria-checked={selected}
                onClick={() => onModeChange(opt.id)}
                className={cn(
                  'rounded-lg px-3 py-2 text-center text-small transition-[background-color,color,box-shadow] duration-150',
                  selected
                    ? 'bg-card font-semibold text-ink shadow-[var(--elevation-card)] ring-1 ring-plot/35'
                    : 'font-medium text-mid hover:text-ink',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {mode === 'auto' ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-paper px-3 py-2.5">
            <span className="text-small text-mid">Auto-detected levels</span>
            <span data-testid="effort-auto-badge">
              <Chip tone={autoDetectedLevels.length >= 2 ? 'blue' : 'plain'}>{autoSummary}</Chip>
            </span>
          </div>
        ) : null}

        {mode === 'off' ? (
          <div
            data-testid="effort-off-notice"
            className="rounded-xl border border-line bg-paper px-3 py-2.5 text-small text-mid"
          >
            Shown as a single model row with no effort picker.
          </div>
        ) : null}

        {mode === 'custom' ? (
          <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-small font-medium text-ink">Allowed effort levels</span>
              <span data-testid="effort-custom-badge">
                <Chip tone={customLevels.length >= 2 ? 'blue' : 'plain'}>{customSummary}</Chip>
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {EFFORT_LEVELS.map((level) => {
                const active = customLevels.includes(level);
                return (
                  <button
                    key={level}
                    type="button"
                    data-testid={`effort-chip-${level}`}
                    aria-pressed={active}
                    onClick={() => onCustomLevelsChange(toggleCustomEffortLevel(customLevels, level))}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-small font-medium transition-[background-color,border-color,color,box-shadow] duration-150',
                      active
                        ? 'border-plot bg-accent-subtle text-plot shadow-[inset_0_0_0_1px_var(--plot)]'
                        : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                    )}
                  >
                    {active ? <Check className="size-3.5 shrink-0" strokeWidth={2.5} aria-hidden="true" /> : null}
                    <span>{EFFORT_LABELS[level]}</span>
                  </button>
                );
              })}
            </div>
            {customLevels.length === 0 ? (
              <p role="alert" data-testid="effort-custom-empty-hint" className="text-caption font-medium text-bad">
                Select at least one level, or choose Off.
              </p>
            ) : customLevels.length === 1 ? (
              <p data-testid="effort-custom-single-hint" className="text-caption text-mid">
                Pick at least two levels to show an effort picker in the editor.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </DrawerSection>
  );
}
