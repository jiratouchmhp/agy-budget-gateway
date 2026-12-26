import { useEffect, useRef } from 'react';
import { ArrowLeft, ArrowRight, Check, CircleAlert, KeyRound, ShieldCheck } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Notice } from '../access/controls';
import { Dialog } from '../ui/Dialog';
import { StepConnection } from './wizard/StepConnection';
import { StepGroups } from './wizard/StepGroups';
import { StepProvider } from './wizard/StepProvider';
import { StepReview } from './wizard/StepReview';
import { StepTest } from './wizard/StepTest';
import { useIdpWizard, type IdpSetupWizardProps, type IdpWizard } from './wizard/useIdpWizard';
import { WIZARD_STEPS } from './wizard/wizardData';

/** The five steps on one line, with a line that fills up as they are done. */
function Steps({ wizard }: { wizard: IdpWizard }) {
  return (
    <nav aria-label="Steps">
      <ol className="flex">
        {WIZARD_STEPS.map(({ step, label }, i) => {
          const now = wizard.step === step;
          const done = step < wizard.step;
          return (
            <li key={step} className="relative flex-1">
              {i > 0 ? (
                <span aria-hidden="true" className="absolute top-[13px] right-[calc(50%+20px)] left-[calc(-50%+20px)] h-0.5 rounded-full bg-line">
                  <span className={cn('block h-full rounded-full bg-plot-fill transition-[width] duration-300', done || now ? 'w-full' : 'w-0')} />
                </span>
              ) : null}
              <button
                type="button"
                data-testid={`idp-wizard-step-${step}`}
                aria-current={now ? 'step' : undefined}
                aria-label={`Step ${step}, ${label}`}
                disabled={!now && !wizard.canJumpTo(step)}
                onClick={() => wizard.jumpTo(step)}
                className="relative mx-auto flex w-full flex-col items-center gap-1.5 rounded-lg text-small disabled:cursor-not-allowed"
              >
                <span
                  className={cn(
                    'grid size-7 place-items-center rounded-full border text-caption font-semibold transition-colors duration-300',
                    now
                      ? 'border-plot bg-plot-fill text-white shadow-[0_0_0_4px_var(--accent-subtle)]'
                      : done
                        ? 'border-plot bg-accent-subtle text-plot'
                        : 'border-line bg-card text-muted',
                  )}
                >
                  {done ? <Check className="size-3.5" strokeWidth={2.5} aria-hidden="true" /> : step}
                </span>
                <span className={cn('hidden sm:block', now ? 'font-semibold text-ink' : done ? 'text-mid' : 'text-muted')}>{label}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-center text-small font-semibold text-ink sm:hidden">{WIZARD_STEPS[wizard.step - 1].label}</p>
    </nav>
  );
}

const PANELS = { 1: StepProvider, 2: StepConnection, 3: StepTest, 4: StepGroups, 5: StepReview } as const;

/** Connects or changes a sign-in source in five steps. Nothing is saved before the last one. */
export function IdpSetupWizard(props: IdpSetupWizardProps) {
  const wizard = useIdpWizard(props);
  const { step, applying, editing } = wizard;
  const topRef = useRef<HTMLDivElement>(null);

  // Each step starts at its top.
  useEffect(() => {
    topRef.current?.scrollIntoView({ block: 'nearest' });
  }, [step]);

  if (!props.open) return null;
  const Panel = PANELS[step];
  const waiting = (step === 3 && (!wizard.testPassed || wizard.testing)) || (step === 4 && !wizard.testPassed);

  return (
    <Dialog
      title={editing ? `Configure ${editing.name}` : 'Connect identity provider'}
      icon={KeyRound}
      size="xl"
      busy={applying}
      onClose={props.onClose}
      testId="idp-setup-wizard-modal"
      closeTestId="idp-wizard-close"
      top={<Steps wizard={wizard} />}
      footer={
        <>
          {step > 1 ? (
            <button type="button" data-testid="idp-wizard-back-btn" disabled={applying} onClick={wizard.back} className="ledger-btn-secondary mr-auto">
              <ArrowLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Back
            </button>
          ) : (
            <button type="button" onClick={props.onClose} className="ledger-btn-secondary mr-auto">
              Cancel
            </button>
          )}
          {step < 5 ? (
            <button type="button" data-testid={`idp-wizard-next-${step}`} disabled={waiting} onClick={wizard.next} className="ledger-btn-primary">
              Next
              <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              id="btn-wizard-apply-idp"
              data-testid="btn-wizard-apply-idp"
              disabled={applying || !wizard.testPassed}
              onClick={() => void wizard.apply()}
              className="ledger-btn-primary"
            >
              <ShieldCheck className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {applying ? 'Saving…' : 'Save and enable'}
            </button>
          )}
        </>
      }
    >
      <div ref={topRef} />
      {wizard.stepError ? (
        <div className="mb-4">
          <Notice tone="bad" icon={CircleAlert} role="alert" testId="idp-wizard-step-error">
            {wizard.stepError}
          </Notice>
        </div>
      ) : null}
      <div key={step} data-testid={`idp-wizard-panel-${step}`} className="anim-fade min-h-[340px]">
        <Panel wizard={wizard} />
      </div>
    </Dialog>
  );
}
