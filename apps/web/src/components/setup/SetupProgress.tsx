import { Check } from 'lucide-react';
import { cn } from '../../utils/cn';
import { STEPS, type WizardStep } from './types';

/**
 * The four steps with what was chosen in each. Beside the form on wide screens, above it on narrow ones.
 * Every step can be opened at any time.
 */
export function SetupProgress({
  current,
  done,
  summary,
  onSelect,
}: {
  current: WizardStep;
  done: Record<WizardStep, boolean>;
  /** What was saved in a finished step. */
  summary: Record<WizardStep, string>;
  onSelect: (step: WizardStep) => void;
}) {
  const count = STEPS.filter((s) => done[s.step]).length;
  return (
    <nav
      aria-label="Setup steps"
      className="anim-rise rounded-2xl border border-line bg-card p-2 shadow-[var(--elevation-card)] lg:sticky lg:top-[76px] lg:p-3"
    >
      <div className="hidden px-2 pt-1 pb-3 lg:block">
        <p className="flex items-baseline justify-between text-body font-semibold text-secondary-ink">
          Setup
          <span className="font-mono-tabular text-small font-medium text-mid">{count} of 4 done</span>
        </p>
        <span aria-hidden="true" className="mt-2 block h-1.5 overflow-hidden rounded-full bg-well">
          <span
            style={{ width: `${count * 25}%` }}
            className={cn('block h-full rounded-full transition-[width] duration-500 ease-smooth', count === 4 ? 'bg-good-fill' : 'bg-viz-1')}
          />
        </span>
      </div>
      <ol className="grid grid-cols-4 gap-1 lg:grid-cols-1">
        {STEPS.map(({ step, icon: Icon, label, about }, i) => {
          const isCurrent = step === current;
          const isDone = done[step];
          return (
            <li key={step} className="relative min-w-0">
              {i < STEPS.length - 1 ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    'absolute transition-colors duration-500',
                    'top-[25px] left-[calc(50%+22px)] h-0.5 w-[calc(100%-40px)] rounded-full lg:top-[44px] lg:left-[24px] lg:h-[calc(100%-36px)] lg:w-0.5',
                    isDone ? 'bg-good-fill' : 'bg-line',
                  )}
                />
              ) : null}
              <button
                type="button"
                id={`onboarding-stepper-${step}`}
                data-testid={`onboarding-stepper-${step}`}
                aria-current={isCurrent ? 'step' : undefined}
                onClick={() => onSelect(step)}
                className={cn(
                  'relative flex w-full flex-col items-center gap-1.5 rounded-xl px-1 py-2 text-center transition-colors focus-visible:-outline-offset-2 lg:flex-row lg:gap-3 lg:px-2 lg:text-left',
                  isCurrent ? 'bg-accent-subtle' : 'hover:bg-well/70',
                )}
              >
                <span
                  className={cn(
                    'grid size-[34px] shrink-0 place-items-center rounded-[10px] transition-colors duration-300',
                    isCurrent ? 'bg-plot-fill text-white' : isDone ? 'bg-good-soft text-good' : 'bg-well text-mid',
                  )}
                >
                  {isDone && !isCurrent ? (
                    <Check className="anim-pop size-[17px]" strokeWidth={2.25} aria-hidden="true" />
                  ) : (
                    <Icon className="size-[17px]" strokeWidth={1.75} aria-hidden="true" />
                  )}
                </span>
                <span className="w-full min-w-0">
                  <span className={cn('block truncate text-caption font-semibold lg:text-body', isCurrent ? 'text-plot' : 'text-ink')}>
                    {label}
                  </span>
                  <span className="hidden truncate text-caption text-mid lg:block" title={isDone ? summary[step] : about}>
                    {isDone ? summary[step] : about}
                  </span>
                  {isDone ? <span className="sr-only">, done</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
