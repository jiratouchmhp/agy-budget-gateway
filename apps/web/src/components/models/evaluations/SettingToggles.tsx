import { useState } from 'react';
import { Check } from 'lucide-react';
import { settingKey, type SettingResult } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { hasMeasuredOrCapped, orderSettings, type EvalView } from './evalModel';
import { ModelDot, fullSetting } from './parts';

/** Fewer settings than this always show side by side, so there is nothing to choose. */
const FEWEST = 3;
/** A comparison needs two. */
const STAY_ON = 2;
const BEFORE_FOLD = 8;

/** Shows and hides settings in every card below. Best score first, the same order as the full table. */
export function SettingToggles({
  view,
  off,
  onChange,
}: {
  view: EvalView;
  /** Keys of the settings that are switched off. */
  off: ReadonlySet<string>;
  onChange: (off: ReadonlySet<string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const settings = orderSettings(view.all.filter(hasMeasuredOrCapped), view.best, view.answer.top);
  if (settings.length < FEWEST) return null;

  const isOn = (r: SettingResult) => !off.has(settingKey(r.setting));
  const locked = settings.filter(isOn).length <= STAY_ON;
  const folds = settings.length > BEFORE_FOLD;
  const shown = folds && !open ? settings.slice(0, BEFORE_FOLD) : settings;

  function toggle(r: SettingResult) {
    const next = new Set(off);
    if (!next.delete(settingKey(r.setting))) next.add(settingKey(r.setting));
    onChange(next);
  }

  return (
    <div
      role="group"
      aria-label="Settings to compare"
      data-testid="eval-toggles"
      className="no-scrollbar -mx-1 flex flex-nowrap items-center gap-2 overflow-x-auto px-1 py-0.5 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:p-0"
    >
      <span className="shrink-0 text-caption font-medium text-muted">Compare:</span>
      {shown.map((r) => {
        const on = isOn(r);
        const stays = on && locked;
        const out = r.ruledOutBy.length > 0;
        const color = out ? 'var(--subtle)' : view.models.shadeOf(r.setting);
        return (
          <button
            key={settingKey(r.setting)}
            type="button"
            aria-pressed={on}
            aria-disabled={stays || undefined}
            aria-label={fullSetting(r)}
            title={
              stays
                ? 'Two settings stay on to compare.'
                : out
                  ? 'Ruled out by a safety check. Click to hide or show.'
                  : r.attempts === 0
                    ? 'Stopped at limit. No scored attempts. Click to hide or show.'
                    : on
                      ? 'Click to hide this setting from the charts below.'
                      : 'Click to include this setting in the charts below.'
            }
            data-testid={`eval-toggle-${settingKey(r.setting)}`}
            onClick={() => !stays && toggle(r)}
            className={cn(
              'inline-flex min-h-10 shrink-0 cursor-pointer items-center gap-2 rounded-full border px-3 text-small font-medium whitespace-nowrap transition-[background-color,border-color,color] duration-150 sm:min-h-8',
              on
                ? 'border-line-strong bg-card text-ink shadow-[var(--elevation-button)] hover:border-plot/50 hover:bg-surface-hover'
                : 'border-dashed border-line-strong bg-transparent text-muted hover:text-ink',
              stays && 'cursor-default hover:border-line-strong hover:bg-card',
            )}
          >
            <ModelDot color={on ? color : 'transparent'} className={on ? undefined : 'border-[1.5px] border-subtle'} />
            {view.models.labelOf(r.setting)}
            {on ? <Check aria-hidden="true" className="size-3 text-muted" strokeWidth={2.25} /> : null}
          </button>
        );
      })}
      {folds ? (
        <button
          type="button"
          data-testid="eval-toggles-more"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className="inline-flex min-h-10 shrink-0 items-center rounded-full px-2.5 text-small font-medium whitespace-nowrap text-plot hover:bg-well sm:min-h-8"
        >
          {open ? 'Show fewer' : `+${settings.length - BEFORE_FOLD} more`}
        </button>
      ) : null}
      {off.size > 0 ? (
        <button
          type="button"
          data-testid="eval-toggles-all"
          onClick={() => onChange(new Set())}
          className="inline-flex min-h-10 shrink-0 items-center rounded-full px-2.5 text-small font-medium whitespace-nowrap text-plot hover:bg-well sm:min-h-8"
        >
          Show all
        </button>
      ) : null}
    </div>
  );
}
