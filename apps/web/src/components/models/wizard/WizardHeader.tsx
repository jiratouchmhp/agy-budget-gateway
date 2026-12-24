import { Fragment } from 'react';
import { AlertTriangle, Check, CheckCircle2, RefreshCw, XCircle, type LucideIcon } from 'lucide-react';
import type { ModelOnboardingReadinessCheck } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { InfoButton } from '../../ui/Card';
import { Chip } from '../../ui/Chip';
import type { Tone } from '../../ui/tones';
import { READINESS_LABEL, WIZARD_STEPS } from './constants';
import type { ModelWizard } from './useModelWizard';

/** Steps shown in the rail (4 steps starting at Model Garden when `minStep === 2`, else 5). */
export function visibleWizardSteps(minStep: number) {
  return WIZARD_STEPS.filter((item) => item.step >= minStep);
}

/** The steps on one line that fills up as they are done. */
export function StepRail({ wizard }: { wizard: ModelWizard }) {
  const { step, minStep, canJumpTo, jumpTo, check } = wizard;
  const steps = visibleWizardSteps(minStep);
  const lastGap = Math.max(1, steps.length - 1);
  const activeIndex = Math.max(
    0,
    steps.findIndex((item) => item.step === step),
  );
  const isFourStep = steps.length === 4;
  return (
    <nav aria-label="Steps" className="border-b border-line px-2 py-3 sm:px-6">
      <ol className={cn('relative grid', isFourStep ? 'grid-cols-4' : 'grid-cols-5')}>
        {/* The line runs from the middle of the first step to the middle of the last one. */}
        <li
          aria-hidden="true"
          className={cn(
            'absolute top-[19px] h-0.5 rounded-full bg-line sm:top-[15px]',
            isFourStep ? 'right-[12.5%] left-[12.5%]' : 'right-[10%] left-[10%]',
          )}
        >
          <span
            style={{ transform: `scaleX(${activeIndex / lastGap})` }}
            className="block h-full origin-left rounded-full bg-plot-fill transition-transform duration-500 ease-smooth"
          />
        </li>
        {steps.map((item, idx) => {
          const current = item.step === step;
          const done = item.step < step;
          const displayNumber = idx + 1;
          // A draft can get to step 5 without a passed check.
          const open = item.step === 4 && done && !check.passed;
          return (
            <li key={item.step} className="relative">
              <button
                type="button"
                data-testid={`model-wizard-step-${item.step}`}
                aria-current={current ? 'step' : undefined}
                disabled={!current && !canJumpTo(item.step)}
                onClick={() => jumpTo(item.step)}
                className="group flex min-h-10 w-full flex-col items-center gap-1 rounded-lg py-1 disabled:cursor-not-allowed sm:py-0"
              >
                <span className="rounded-full bg-card px-1.5">
                  <span
                    className={cn(
                      'grid size-[30px] place-items-center rounded-full border font-mono-tabular text-small font-semibold transition-[background-color,border-color,color,box-shadow] duration-300',
                      current
                        ? 'border-plot-fill bg-plot-fill text-white shadow-[0_0_0_4px_var(--accent-subtle)]'
                        : open
                          ? 'border-warn-fill bg-warn-soft text-warn'
                          : done
                            ? 'border-plot-fill bg-accent-subtle text-plot group-hover:bg-card'
                            : 'border-line-strong bg-card text-muted',
                    )}
                  >
                    {open ? (
                      <AlertTriangle className="size-4" strokeWidth={2} aria-hidden="true" />
                    ) : done ? (
                      <Check className="anim-pop size-4" strokeWidth={2.25} aria-hidden="true" />
                    ) : (
                      displayNumber
                    )}
                  </span>
                </span>
                <span
                  className={cn(
                    'text-caption sm:text-small',
                    current ? 'font-semibold text-secondary-ink' : done ? 'font-medium text-ink' : 'text-muted',
                  )}
                >
                  {item.label}
                  {done ? <span className="sr-only">{open ? ' (not passed)' : ' (done)'}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

const READY_LOOK: Record<ModelOnboardingReadinessCheck['status'], { tone: Tone; icon: LucideIcon; word: string }> = {
  pass: { tone: 'good', icon: CheckCircle2, word: 'ready' },
  warn: { tone: 'warn', icon: AlertTriangle, word: 'needs attention' },
  fail: { tone: 'bad', icon: XCircle, word: 'not working' },
};

/** Whether the gateway and what it depends on can take a new model right now. */
export function ReadinessStrip({ wizard }: { wizard: ModelWizard }) {
  const { readiness, loadingReadiness, loadReadiness } = wizard.sources;
  const visibleChecks = (readiness?.checks ?? []).filter(
    (chk) => !wizard.modelGardenMaasOnly || chk.id !== 'credential_vault',
  );
  const open = visibleChecks.filter((c) => c.status !== 'pass');
  return (
    <section
      aria-label="Is the gateway ready"
      data-testid="model-wizard-readiness-strip"
      className="flex items-center gap-2 border-b border-line bg-paper px-4 py-1.5 text-caption sm:px-6"
    >
      {readiness ? (
        <>
          <span className="shrink-0 font-semibold text-ink">
            {readiness.overallStatus === 'blocked'
              ? 'Not ready'
              : readiness.overallStatus === 'degraded'
                ? 'Ready, with advice'
                : 'Ready'}
          </span>
          <div
            tabIndex={0}
            role="group"
            aria-label="What was checked"
            className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto rounded-full"
          >
            {visibleChecks.map((chk) => {
              const look = READY_LOOK[chk.status];
              const name = READINESS_LABEL[chk.id] ?? chk.label;
              return (
                <span key={chk.id} data-testid={`readiness-chip-${chk.id}`} className="shrink-0">
                  <Chip
                    tone={look.tone}
                    icon={look.icon}
                    title={`${chk.detail}${chk.remediation ? ` ${chk.remediation}` : ''}`}
                  >
                    {name}
                    <span className="sr-only"> {look.word}</span>
                  </Chip>
                </span>
              );
            })}
          </div>
          {open.length > 0 ? (
            <InfoButton
              label="What needs attention"
              text={open.map((chk, i) => (
                <Fragment key={chk.id}>
                  <span className={cn('block font-semibold text-ink', i > 0 && 'mt-2')}>
                    {READINESS_LABEL[chk.id] ?? chk.label}
                  </span>
                  <span className="block break-words">{chk.remediation ?? chk.detail}</span>
                </Fragment>
              ))}
            />
          ) : null}
        </>
      ) : (
        <span className="py-[3px] text-mid">
          {loadingReadiness ? 'Checking the gateway…' : 'The state of the gateway is not known.'}
        </span>
      )}
      <button
        type="button"
        disabled={loadingReadiness}
        onClick={() => void loadReadiness()}
        aria-label="Check the gateway again"
        title="Check again"
        className="-mr-1.5 ml-auto grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink disabled:opacity-60 sm:size-7"
      >
        <RefreshCw
          className={cn('size-3.5', loadingReadiness && 'animate-spin')}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>
    </section>
  );
}
