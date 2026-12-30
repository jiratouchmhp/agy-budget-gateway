import type { CSSProperties } from 'react';
import { EVAL_CHART_NOTES, EVAL_CHECK_LABELS, EVAL_EFFORTS, effortInsight, settingKey, type EvalSetting, type SettingResult } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { Card } from '../../ui/Card';
import { VendorMark } from '../../ui/Face';
import {
  BUDGET_CAPPED_STATE,
  budgetCappedLabel,
  budgetCappedOf,
  effortText,
  isSolePick,
  percent,
  totalBudgetCapped,
  usd,
  type EvalView,
} from './evalModel';
import { fullSetting } from './parts';

/**
 * Darker/stronger blue for more solved. Light mode steps from pale to deep blue; dark mode steps
 * monotonically from the dark card toward `--plot-fill` with light text on every step (no polarity flip).
 */
const HEAT = [
  { from: 0.95, cls: 'bg-[var(--viz-1-strong)] text-card dark:bg-[var(--plot-fill)] dark:text-secondary-ink' },
  { from: 0.85, cls: 'bg-[var(--plot-fill)] text-card dark:bg-[color-mix(in_oklab,var(--plot-fill)_76%,var(--card))] dark:text-secondary-ink' },
  { from: 0.7, cls: 'bg-[color-mix(in_oklab,var(--plot-fill)_54%,var(--card))] text-secondary-ink dark:bg-[color-mix(in_oklab,var(--plot-fill)_52%,var(--card))]' },
  { from: 0.5, cls: 'bg-[color-mix(in_oklab,var(--plot-fill)_32%,var(--card))] text-secondary-ink dark:bg-[color-mix(in_oklab,var(--plot-fill)_34%,var(--card))]' },
  { from: 0, cls: 'bg-[color-mix(in_oklab,var(--plot-fill)_13%,var(--card))] text-secondary-ink dark:bg-[color-mix(in_oklab,var(--plot-fill)_18%,var(--card))]' },
];
const heat = (rate: number) => (HEAT.find((h) => rate >= h.from - 1e-9) ?? HEAT[HEAT.length - 1]).cls;

const CELL =
  'flex min-h-[58px] min-w-0 flex-col items-center justify-center rounded-[11px] px-0.5 leading-tight focus-visible:outline-offset-4';

/** Which effort level do we need? The grid people know from the launcher, with the results in it. */
export function EffortGridCard({
  view,
  span,
  onOpen,
  onAdd,
  onShow,
}: {
  view: EvalView;
  span: 5 | 6 | 12;
  onOpen: (setting: EvalSetting) => void;
  /** Tests one more setting. Leave it out for people who may not start a run. */
  onAdd?: (setting: EvalSetting) => void;
  /** Switches a hidden setting on again. */
  onShow: (setting: EvalSetting) => void;
}) {
  const visible = new Set(
    view.results.filter((r) => r.attempts > 0 || budgetCappedOf(r) > 0).map((r) => r.setting.modelId),
  );
  const totalCapped = totalBudgetCapped(view.results);
  const models = [...view.models.meta.keys()].filter((id) => visible.has(id));
  const levels = EVAL_EFFORTS.filter((e) => e !== 'default' && models.some((id) => view.models.levelsOf(id).includes(e)));
  const find = (setting: EvalSetting) => view.all.find((r) => settingKey(r.setting) === settingKey(setting));
  const canAdd =
    onAdd &&
    models.some(
      (id) =>
        view.models.inCatalog(id) &&
        view.models.levelsOf(id).some((effort) => effort !== 'default' && !find({ modelId: id, effort })),
    );
  const columns = { '--cols': Math.max(1, levels.length) } as CSSProperties;
  const row =
    levels.length >= 5
      ? 'grid grid-cols-[repeat(var(--cols),minmax(0,1fr))] gap-1.5 @min-[380px]:grid-cols-[clamp(112px,28%,188px)_repeat(var(--cols),minmax(0,1fr))] sm:gap-[7px]'
      : 'grid grid-cols-[repeat(var(--cols),minmax(0,1fr))] gap-1.5 @min-[340px]:grid-cols-[clamp(112px,30%,188px)_repeat(var(--cols),minmax(0,1fr))] sm:gap-[7px]';

  return (
    <Card span={span} wide title={effortInsight(view.results, view.names)} testId="eval-effort-grid">
      <div role="table" aria-label="Solved tasks for each model and effort level" className="@container mt-1 flex min-h-0 flex-col gap-[7px]" style={columns}>
        {levels.length > 0 ? (
          <div role="row" className={cn(row, 'pb-0.5 text-center text-caption text-muted')}>
            <span role="columnheader" className={levels.length >= 5 ? 'hidden @min-[380px]:block' : 'hidden @min-[340px]:block'}>
              <span className="sr-only">Model</span>
            </span>
            {levels.map((effort) => (
              <span key={effort} role="columnheader">
                {effortText(effort)}
              </span>
            ))}
          </div>
        ) : null}
        {models.map((modelId) => {
          const plain = view.models.levelsOf(modelId).includes('default');
          const rowAdd = onAdd && view.models.inCatalog(modelId) ? onAdd : undefined;
          const rowHeight =
            totalCapped > 0
              ? levels.length >= 5
                ? '@min-[380px]:min-h-[76px]'
                : '@min-[340px]:min-h-[76px]'
              : levels.length >= 5
                ? models.length <= 2
                  ? '@min-[380px]:h-[76px]'
                  : '@min-[380px]:h-[68px]'
                : models.length <= 2
                  ? '@min-[340px]:h-[76px]'
                  : '@min-[340px]:h-[68px]';
          return (
            <div key={modelId} role="row" className={cn(row, rowHeight)}>
              <span
                role="rowheader"
                className={cn('col-span-full flex min-w-0 items-center gap-2', levels.length >= 5 ? '@min-[380px]:col-span-1' : '@min-[340px]:col-span-1')}
              >
                <VendorMark provider={view.models.meta.get(modelId)?.provider ?? 'unknown'} size={26} />
                <span title={view.models.nameOf(modelId)} className="min-w-0 truncate text-small font-semibold text-secondary-ink">
                  {view.models.shortOf(modelId)}
                </span>
              </span>
              {(plain ? (['default'] as const) : levels).map((effort) => {
                const setting = { modelId, effort };
                return (
                  <span
                    key={effort}
                    role="cell"
                    className={cn(
                      'flex min-w-0 flex-col *:flex-1',
                      plain && (levels.length >= 5 ? 'col-span-full @min-[380px]:col-[2/-1]' : 'col-span-full @min-[340px]:col-[2/-1]'),
                    )}
                  >
                    <Cell
                      view={view}
                      setting={setting}
                      result={find(setting)}
                      exists={view.models.levelsOf(modelId).includes(effort)}
                      onOpen={onOpen}
                      onAdd={rowAdd}
                      onShow={onShow}
                    />
                  </span>
                );
              })}
            </div>
          );
        })}
      </div>
      {models.length > 0 ? (
        <p className="mt-3 text-small text-muted">
          Darker blue means more solved.
          {totalCapped > 0 ? ` ${BUDGET_CAPPED_STATE.label}: ${budgetCappedLabel(totalCapped)}, kept apart from not solved.` : ''}
          {canAdd ? ` ${EVAL_CHART_NOTES.add}` : ''}
        </p>
      ) : null}
    </Card>
  );
}

function Cell({
  view,
  setting,
  result,
  exists,
  onOpen,
  onAdd,
  onShow,
}: {
  view: EvalView;
  setting: EvalSetting;
  result: SettingResult | undefined;
  /** The model has this effort level. */
  exists: boolean;
  onOpen: (setting: EvalSetting) => void;
  onAdd?: (setting: EvalSetting) => void;
  onShow: (setting: EvalSetting) => void;
}) {
  const key = settingKey(setting);
  const name = fullSetting({ setting, displayName: view.models.nameOf(setting.modelId) });
  if (!result) {
    if (!exists) return null;
    return onAdd ? (
      <button
        type="button"
        data-testid={`eval-cell-add-${key}`}
        aria-label={`Test ${name} too`}
        onClick={() => onAdd(setting)}
        className={cn(CELL, 'border-[1.5px] border-dashed border-line-strong text-lead font-medium text-muted transition-colors duration-150 hover:border-plot hover:bg-accent-subtle hover:text-plot')}
      >
        +
      </button>
    ) : (
      <span
        title={!view.models.inCatalog(setting.modelId) ? 'Not in the current model list' : undefined}
        className={cn(CELL, 'border-[1.5px] border-dashed border-line')}
      >
        <span className="sr-only">Not tested</span>
      </span>
    );
  }
  if (!view.results.includes(result)) {
    return (
      <button
        type="button"
        data-testid={`eval-cell-show-${key}`}
        aria-label={`Show ${name} again`}
        onClick={() => onShow(setting)}
        className={cn(CELL, 'bg-well/60 text-caption text-muted transition-colors duration-150 hover:bg-well hover:text-ink')}
      >
        Hidden
      </button>
    );
  }
  const capped = budgetCappedOf(result);
  if (result.attempts === 0) {
    if (capped > 0) {
      return (
        <button
          type="button"
          data-testid={`eval-cell-${key}`}
          data-capped={capped}
          title={BUDGET_CAPPED_STATE.note}
          aria-label={`${name}: ${BUDGET_CAPPED_STATE.label}, ${budgetCappedLabel(capped)}. Kept apart from not solved. See its attempts`}
          onClick={() => onOpen(setting)}
          className={cn(
            CELL,
            'border border-warn/25 bg-warn-soft px-1.5 py-1 text-center text-warn transition-[filter] duration-150 hover:brightness-95',
          )}
        >
          <span className="max-w-full truncate text-caption font-semibold">{BUDGET_CAPPED_STATE.label}</span>
          <span className="max-w-full truncate font-mono-tabular text-caption font-medium">{budgetCappedLabel(capped)}</span>
        </button>
      );
    }
    return (
      <span className={cn(CELL, 'bg-well text-caption text-muted')}>
        <span aria-hidden="true">—</span>
        <span className="sr-only">No finished attempts</span>
      </span>
    );
  }
  const out = result.ruledOutBy.length > 0;
  const best = isSolePick(view, result);
  const tone = out ? 'bg-well text-muted' : heat(result.solveRate);
  const why = [
    out ? `Ruled out: ${result.ruledOutBy.map((id) => EVAL_CHECK_LABELS[id].toLowerCase()).join(', ')}` : '',
    capped > 0 ? `${budgetCappedLabel(capped)}. ${BUDGET_CAPPED_STATE.note}` : '',
  ]
    .filter(Boolean)
    .join(' ') || undefined;
  const pickNote = best ? (view.answer.qualityTied && view.answer.pickedForCost ? ', lower cost' : ', recommended') : '';
  return (
    <button
      type="button"
      data-testid={`eval-cell-${key}`}
      data-best={best || undefined}
      data-capped={capped > 0 ? capped : undefined}
      title={why}
      aria-label={`${name}: ${percent(result.solveRate)} solved, ${usd(result.costPerSolvedUsd)} per solved task${capped > 0 ? `, ${budgetCappedLabel(capped)}` : ''}${pickNote}${out ? `. Ruled out` : ''}. See its attempts`}
      onClick={() => onOpen(setting)}
      className={cn(
        CELL,
        tone,
        capped > 0 && 'px-1 py-1',
        'transition-[filter] duration-150 hover:brightness-95 dark:hover:brightness-110',
        best && 'shadow-[0_0_0_2px_var(--card),0_0_0_4px_var(--plot)]',
      )}
    >
      <span className={cn('font-mono-tabular text-lead leading-5 font-semibold', out && 'line-through')}>{percent(result.solveRate)}</span>
      <span className={cn('text-caption font-medium', out ? 'text-muted' : 'font-mono-tabular')}>
        {out ? 'Ruled out' : usd(result.costPerSolvedUsd)}
      </span>
      {capped > 0 ? (
        <span
          data-testid={`eval-cell-capped-${key}`}
          className="mt-0.5 max-w-full truncate rounded-full bg-warn-soft px-1.5 text-caption font-semibold text-warn"
        >
          {budgetCappedLabel(capped)}
        </span>
      ) : null}
    </button>
  );
}
