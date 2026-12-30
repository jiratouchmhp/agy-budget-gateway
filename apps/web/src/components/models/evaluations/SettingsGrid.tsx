import { useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Minus } from 'lucide-react';
import { EVAL_MAX_SETTINGS, settingKey, type EvalEffort } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { VendorMark } from '../../ui/Face';
import { SearchBox } from '../../ui/SearchBox';
import { BUDGET_CAPPED_STATE, budgetCappedLabel, usd } from './evalModel';
import {
  NO_PICKS,
  allAtMedium,
  gridLevels,
  levelState,
  levelText,
  orderGridModels,
  samePicks,
  togglePick,
  toggleLevel,
  type GridModel,
  type Picks,
} from './launcherModel';

/** A search field appears above this many models. */
const SEARCH_ABOVE = 12;
/** A longer list starts with its first six (selected and priced first), plus everything that is picked. */
const FOLD_ABOVE = 8;
const FIRST = 6;

/** The name column, then one column per effort level. Narrow drawers put the levels under the name instead. */
const ROW =
  'grid items-center gap-2 px-3 @min-[580px]:grid-cols-[minmax(150px,1fr)_repeat(var(--levels),minmax(64px,92px))]';

const NO_CAPPED: ReadonlyMap<string, number> = new Map();

/** Every model and effort level is one button. A column title picks its level for every model. */
export function SettingsGrid({
  models,
  picks,
  onPicks,
  prices,
  budgetCapped = NO_CAPPED,
  lastRun = NO_PICKS,
  teamSetting = null,
  missing = 0,
}: {
  models: readonly GridModel[];
  picks: Picks;
  onPicks: (next: Picks) => void;
  /** Average cost of one task by setting key. */
  prices: ReadonlyMap<string, number>;
  /** Optional count of attempts stopped at the per-attempt spend cap in the latest run, by setting key. */
  budgetCapped?: ReadonlyMap<string, number>;
  /** What the newest run compared, as far as it is still offered. */
  lastRun?: Picks;
  /** The setting that is used most today. */
  teamSetting?: { key: string; name: string } | null;
  /** How many settings of the run this started from are not offered any more. */
  missing?: number;
}) {
  const [query, setQuery] = useState('');
  const [unfolded, setUnfolded] = useState(false);
  /** Captured once on open so clicking cells never makes rows jump under the pointer. */
  const [initialSelected] = useState<ReadonlySet<string>>(() => modelsWith(models, picks));
  const [initialPrices] = useState<ReadonlyMap<string, number>>(() => prices);
  /** Rows that had a pick stay in a folded list, so that no row disappears under the pointer. */
  const [kept, setKept] = useState<ReadonlySet<string>>(() => initialSelected);

  const ordered = useMemo(
    () => orderGridModels(models, initialSelected, initialPrices),
    [models, initialSelected, initialPrices],
  );
  const levels = useMemo(() => gridLevels(ordered), [ordered]);
  const medium = useMemo(() => allAtMedium(ordered), [ordered]);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length > 0
    ? ordered.filter((m) => words.every((w) => `${m.name} ${m.modelId} ${m.provider}`.toLowerCase().includes(w)))
    : ordered;
  const folds = words.length === 0 && !unfolded && ordered.length > FOLD_ABOVE;
  const shown = folds ? found.filter((m, i) => i < FIRST || kept.has(m.modelId)) : found;
  const hiddenCount = ordered.length - shown.length;
  const hasPrices = ordered.some((m) => m.levels.some((effort) => prices.has(settingKey({ modelId: m.modelId, effort }))));
  const totalCapped = ordered.reduce(
    (sum, m) =>
      sum + m.levels.reduce((inner, effort) => inner + (budgetCapped.get(settingKey({ modelId: m.modelId, effort })) ?? 0), 0),
    0,
  );

  function pick(next: Picks) {
    setKept((prev) => new Set([...prev, ...modelsWith(models, next)]));
    onPicks(next);
  }

  if (models.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-line-strong px-4 py-8 text-center text-small text-muted">
        No model is ready to test. Turn one on in the catalog first.
      </p>
    );
  }

  return (
    <section aria-label="Models and effort" className="space-y-3" data-testid="eval-settings-grid">
      <div className="flex flex-wrap items-center gap-2">
        {lastRun.size > 0 ? (
          <Shortcut testId="eval-pick-last-run" on={samePicks(picks, lastRun)} onClick={() => pick(lastRun)}>
            Same as last run
          </Shortcut>
        ) : null}
        {levels.includes('medium') ? (
          <Shortcut testId="eval-pick-medium" on={samePicks(picks, medium)} onClick={() => pick(medium)}>
            All at Medium
          </Shortcut>
        ) : null}
        {teamSetting ? (
          <Shortcut
            testId="eval-pick-team"
            title={`${teamSetting.name}. Used most in your organization.`}
            on={picks.has(teamSetting.key)}
            onClick={() => pick(togglePick(picks, teamSetting.key))}
          >
            What my team uses
          </Shortcut>
        ) : null}
        <button
          type="button"
          data-testid="eval-pick-none"
          disabled={picks.size === 0}
          onClick={() => pick(NO_PICKS)}
          className={cn(PILL, 'border-line bg-card text-ink enabled:hover:border-line-strong enabled:hover:bg-well disabled:opacity-45')}
        >
          Clear
        </button>
        <p
          data-testid="eval-setting-count"
          className={cn(
            'ml-auto text-small font-semibold',
            picks.size > EVAL_MAX_SETTINGS ? 'text-bad' : picks.size > 0 ? 'text-plot' : 'text-muted',
          )}
        >
          {picks.size > EVAL_MAX_SETTINGS
            ? `${picks.size} selected, ${EVAL_MAX_SETTINGS} at most`
            : picks.size > 0
              ? `${picks.size} selected`
              : 'None selected'}
        </p>
      </div>

      <div
        onKeyDown={moveFocus}
        style={{ '--levels': Math.max(1, levels.length) } as CSSProperties}
        className="@container overflow-clip rounded-xl border border-line bg-card"
      >
        {levels.length > 0 || ordered.length > SEARCH_ABOVE ? (
          <div data-row="" className={cn(ROW, 'gap-y-1 border-b border-line bg-head py-1.5 @min-[580px]:gap-y-2')}>
            {ordered.length > SEARCH_ABOVE ? (
              <SearchBox
                value={query}
                onChange={setQuery}
                label="Find a model"
                placeholder="Find a model"
                testId="eval-model-search"
                className="sm:w-full! [&>input]:bg-card"
              />
            ) : (
              <span aria-hidden="true" className="hidden text-caption font-medium text-mid @min-[580px]:block">
                Model
              </span>
            )}
            {levels.length > 0 ? (
              <>
                <span aria-hidden="true" className="px-1 text-caption text-muted @min-[580px]:hidden">
                  For every model
                </span>
                <div className="grid grid-cols-[repeat(var(--levels),minmax(0,1fr))] gap-1 @min-[580px]:contents">
                  {levels.map((level) => {
                    const state = levelState(found, picks, level);
                    const everyone = found.some((m) => m.levels.includes(level));
                    return (
                      <button
                        key={level}
                        type="button"
                        data-cell=""
                        data-level={level}
                        data-testid={`eval-level-${level}`}
                        aria-pressed={state}
                        aria-label={`${levelText(level)} for every model${words.length > 0 ? ' shown' : ''}`}
                        disabled={!everyone}
                        onClick={() => pick(toggleLevel(found, picks, level))}
                        className="flex min-h-9 min-w-0 items-center justify-center gap-1 rounded-lg px-0.5 text-caption font-medium whitespace-nowrap text-mid transition-colors hover:bg-card hover:text-ink disabled:opacity-40 @min-[580px]:min-h-7 @min-[580px]:gap-1.5 @min-[580px]:px-1"
                      >
                        <Tick state={state} />
                        {levelText(level)}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        <ul className="divide-y divide-line">
          {shown.map((model) => (
            <li key={model.modelId} data-row="" data-testid={`eval-model-row-${model.modelId}`} className={cn(ROW, 'py-2 @min-[580px]:py-1.5')}>
              <div className="flex min-w-0 items-center gap-2.5">
                <VendorMark provider={model.provider} size={28} />
                <span className="min-w-0">
                  <span className="line-clamp-2 text-small font-semibold break-words text-ink">{model.name}</span>
                  {model.outside ? <span className="block text-caption text-warn">Runs outside Google Cloud</span> : null}
                </span>
              </div>
              <div
                role="group"
                aria-label={`Effort levels for ${model.name}`}
                className="grid grid-cols-[repeat(var(--levels),minmax(0,1fr))] gap-1 @min-[580px]:contents"
              >
                {model.levels.map((effort) => {
                  const key = settingKey({ modelId: model.modelId, effort });
                  return (
                    <Cell
                      key={effort}
                      model={model}
                      effort={effort}
                      index={levels.indexOf(effort)}
                      price={prices.get(key)}
                      capped={budgetCapped.get(key) ?? 0}
                      on={picks.has(key)}
                      onClick={() => pick(togglePick(picks, key))}
                    />
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
        {shown.length === 0 ? (
          <p className="px-4 py-8 text-center text-small text-muted">No model matches “{query}”.</p>
        ) : null}
        {folds && hiddenCount > 0 ? (
          <button
            type="button"
            data-testid="eval-models-more"
            onClick={() => setUnfolded(true)}
            className="block min-h-10 w-full border-t border-line px-3 text-small font-medium text-plot transition-colors hover:bg-row-hover focus-visible:-outline-offset-2"
          >
            Show {hiddenCount} more {hiddenCount === 1 ? 'model' : 'models'}
          </button>
        ) : null}
      </div>

      <p className="text-caption text-muted">
        {missing > 0
          ? `${missing} of the settings in that run ${missing === 1 ? 'is' : 'are'} no longer offered. `
          : ''}
        {levels.length > 0 ? 'Click a column title to pick that level for every model. ' : ''}
        {hasPrices
          ? 'The price is the average for one task. No price means not tested yet.'
          : 'After the first run you see here what one task costs.'}
        {totalCapped > 0
          ? ` ${BUDGET_CAPPED_STATE.label}: ${budgetCappedLabel(totalCapped)} in the last run, kept apart from not solved.`
          : ''}
      </p>
    </section>
  );
}

const modelsWith = (models: readonly GridModel[], picks: Picks): Set<string> =>
  new Set(
    models
      .filter((m) => m.levels.some((effort) => picks.has(settingKey({ modelId: m.modelId, effort }))))
      .map((m) => m.modelId),
  );

const PILL =
  'inline-flex min-h-10 items-center rounded-full border px-3.5 text-small font-medium transition-[background-color,border-color,color] duration-150 sm:min-h-8';

function Shortcut({
  on,
  onClick,
  title,
  testId,
  children,
}: {
  on: boolean;
  onClick: () => void;
  title?: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        PILL,
        on
          ? 'border-accent-border bg-accent-subtle text-plot'
          : 'border-line bg-card text-ink hover:border-line-strong hover:bg-well',
      )}
    >
      {children}
    </button>
  );
}

function Tick({ state }: { state: boolean | 'mixed' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-3 shrink-0 place-items-center rounded-[4px] border transition-colors @min-[580px]:size-3.5',
        state ? 'border-plot-fill bg-plot-fill text-white' : 'border-line-strong bg-card',
      )}
    >
      {state === 'mixed' ? (
        <Minus className="size-2.5" strokeWidth={4} />
      ) : state ? (
        <Check className="size-2.5" strokeWidth={4} />
      ) : null}
    </span>
  );
}

function Cell({
  model,
  effort,
  index,
  price,
  capped,
  on,
  onClick,
}: {
  model: GridModel;
  effort: EvalEffort;
  index: number;
  price?: number;
  capped: number;
  on: boolean;
  onClick: () => void;
}) {
  const plain = effort === 'default';
  const name = plain ? model.name : `${model.name}, ${levelText(effort)} effort`;
  const cappedText = capped > 0 ? `, ${budgetCappedLabel(capped)}` : '';
  return (
    <button
      type="button"
      data-cell=""
      data-level={effort}
      data-capped={capped > 0 ? capped : undefined}
      data-testid={`eval-effort-${model.modelId}-${effort}`}
      aria-pressed={on}
      aria-label={`${price === undefined ? `${name}, not tested yet` : `${name}, ${usd(price)} for one task`}${cappedText}`}
      title={capped > 0 ? `${budgetCappedLabel(capped)}. ${BUDGET_CAPPED_STATE.note}` : undefined}
      onClick={onClick}
      style={{ '--col-sm': index + 1, '--col': index + 2 } as CSSProperties}
      className={cn(
        'flex min-h-12 min-w-0 flex-col items-center justify-center rounded-[11px] border px-0.5 text-caption font-semibold transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.97] @min-[580px]:text-small',
        capped > 0 && 'py-1',
        plain ? 'col-span-full @min-[580px]:col-[2/-1]' : 'col-start-(--col-sm) @min-[580px]:col-start-(--col)',
        on
          ? 'border-plot-fill bg-plot-fill text-white shadow-[var(--elevation-button-primary)] hover:border-plot-hover hover:bg-plot-hover'
          : 'border-line bg-card text-mid hover:border-plot hover:bg-accent-subtle hover:text-ink',
      )}
    >
      {levelText(effort)}
      {price === undefined ? null : (
        <span className={cn('font-mono-tabular text-caption font-normal', on ? 'text-white/85' : 'text-muted')}>{usd(price)}</span>
      )}
      {capped > 0 ? (
        <span
          data-testid={`eval-effort-capped-${model.modelId}-${effort}`}
          className="mt-0.5 max-w-full truncate rounded-full bg-warn-soft px-1.5 text-caption font-medium text-warn"
        >
          {budgetCappedLabel(capped)}
        </span>
      ) : null}
    </button>
  );
}

/** Arrow keys walk through the grid. Tab still reaches every button. */
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
  const from = (e.target as HTMLElement).closest<HTMLElement>('[data-cell]');
  if (!step || !from) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-row]')].map((row) => [
    ...row.querySelectorAll<HTMLButtonElement>('[data-cell]:not(:disabled)'),
  ]);
  const y = rows.findIndex((row) => row.some((cell) => cell === from));
  const x = rows[y].findIndex((cell) => cell === from);
  const next = step[0] === 0 ? rows[y] : (rows[y + step[0]] ?? []);
  const to =
    step[0] === 0
      ? next[x + step[1]]
      : (next.find((cell) => cell.dataset.level === from.dataset.level) ?? next[Math.min(x, next.length - 1)]);
  if (!to) return;
  e.preventDefault();
  to.focus();
}
