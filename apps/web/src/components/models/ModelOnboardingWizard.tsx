import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, ArrowLeft, ArrowRight, Cpu, X } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Chip, IconTile } from '../ui/Chip';
import { useClosingCopy } from '../ui/motion';
import { AccessStep } from './wizard/AccessStep';
import { CheckStep } from './wizard/CheckStep';
import { ConnectionStep } from './wizard/ConnectionStep';
import { READINESS_LABEL } from './wizard/constants';
import { Notice } from './wizard/parts';
import { PriceStep } from './wizard/PriceStep';
import { SourceStep } from './wizard/SourceStep';
import { SummaryPanel } from './wizard/SummaryPanel';
import type { ModelOnboardingWizardProps, WizardStep } from './wizard/types';
import { useModelWizard, type ModelWizard } from './wizard/useModelWizard';
import { ReadinessStrip, StepRail } from './wizard/WizardHeader';

export type { ModelOnboardingWizardProps, ModelWizardTeamOption } from './wizard/types';

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]';

const NEXT_LABEL: Record<Exclude<WizardStep, 5>, string> = {
  1: 'Next: connection',
  2: 'Next: price',
  3: 'Next: checks',
  4: 'Next: access',
};

/** Adds a model to the catalog in five steps. */
export function ModelOnboardingWizard(props: ModelOnboardingWizardProps) {
  const wizard = useModelWizard(props);
  if (!props.open) return null;
  return <WizardDialog wizard={wizard} onClose={props.onClose} />;
}

function WizardDialog({ wizard, onClose }: { wizard: ModelWizard; onClose: () => void }) {
  const { step, stepError, publishError, publishing, external, sources } = wizard;
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const busyRef = useRef(publishing);
  closeRef.current = onClose;
  busyRef.current = publishing;
  useClosingCopy(rootRef);

  // Focus moves in, stays in, and goes back to where it was. Esc closes, except while the model is being added.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) {
        e.stopPropagation();
        closeRef.current();
      }
      if (e.key !== 'Tab' || !panel) return;
      const stops = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      const now = document.activeElement;
      if (!panel.contains(now)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && now === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && now === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, []);

  // Each step starts at its top, and so does an error.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
    bodyRef.current?.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => {
    if (stepError || publishError) bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [stepError, publishError]);

  const blocked = sources.readiness?.overallStatus === 'blocked' ? sources.readiness : null;
  const panels: Record<WizardStep, ReactNode> = {
    1: <SourceStep wizard={wizard} />,
    2: <ConnectionStep wizard={wizard} />,
    3: <PriceStep wizard={wizard} />,
    4: <CheckStep wizard={wizard} />,
    5: <AccessStep wizard={wizard} />,
  };

  return createPortal(
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="model-wizard-title"
      aria-busy={publishing || undefined}
      data-testid="model-onboarding-wizard-modal"
      className="anim-scrim fixed inset-0 z-50 flex items-center justify-center bg-scrim sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !publishing) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={cn(
          'anim-pop flex h-dvh w-full max-w-5xl flex-col overflow-hidden bg-card shadow-[var(--shadow-floating)] transition-[height] duration-300 ease-smooth sm:rounded-2xl sm:border sm:border-line',
          step === 1 ? 'sm:h-[min(860px,94dvh)] md:h-[min(660px,94dvh)]' : 'sm:h-[min(860px,94dvh)]',
        )}
      >
        <header className="flex items-center gap-3 px-4 pt-3.5 pb-3 sm:px-6">
          <IconTile icon={Cpu} />
          <h2 id="model-wizard-title" className="text-lead font-semibold text-secondary-ink">
            Add model
          </h2>
          <Chip tone={external ? 'warn' : 'good'}>{external ? 'Leaves Google Cloud' : 'Stays in Google Cloud'}</Chip>
          <button
            type="button"
            data-testid="model-wizard-close"
            disabled={publishing}
            onClick={onClose}
            aria-label="Close"
            className="-mr-2 ml-auto grid size-10 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink active:scale-95 disabled:opacity-50 sm:size-8"
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>

        <StepRail wizard={wizard} />
        <ReadinessStrip wizard={wizard} />

        <div
          ref={bodyRef}
          tabIndex={-1}
          className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-paper px-4 py-4 outline-none sm:px-6 sm:py-5"
        >
          {blocked ? (
            <Notice icon={AlertCircle} title="Gateway prerequisites not met" testId="model-wizard-readiness-blocked-alert">
              {blocked.checks
                .filter((c) => c.severity === 'critical' && c.status === 'fail')
                .map((c) => `${READINESS_LABEL[c.id] ?? c.label}: ${c.detail}`)
                .join(' ')}
            </Notice>
          ) : null}
          {stepError ? (
            <Notice icon={AlertCircle} testId="model-wizard-step-error">
              {stepError}
            </Notice>
          ) : null}

          {step === 1 ? (
            panels[1]
          ) : (
            <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_272px] lg:gap-5">
              <div key={step} className="min-w-0">
                {panels[step]}
              </div>
              <SummaryPanel wizard={wizard} />
            </div>
          )}
        </div>

        <WizardFooter wizard={wizard} onClose={onClose} />
      </div>
    </div>,
    document.body,
  );
}

function WizardFooter({ wizard, onClose }: { wizard: ModelWizard; onClose: () => void }) {
  const { step, minStep, goNext, goBack, check, publishing, canPublish, publish, isDraft, newKey } = wizard;
  // The form for a new key has its own main button while it is open.
  const nextLook = step === 2 && newKey.open ? 'ledger-btn-secondary' : 'ledger-btn-primary';
  return (
    <footer className="flex items-center justify-between gap-3 border-t border-line bg-card px-4 py-3 sm:px-6">
      {step > minStep ? (
        <button
          type="button"
          data-testid="model-wizard-back-btn"
          disabled={publishing}
          onClick={goBack}
          className="ledger-btn-secondary"
        >
          <ArrowLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          Back
        </button>
      ) : (
        <button type="button" disabled={publishing} onClick={onClose} className="ledger-btn-secondary">
          Cancel
        </button>
      )}

      {step < 5 ? (
        <button
          type="button"
          data-testid={`model-wizard-next-${step}`}
          disabled={step === 4 && (!check.passed || check.running)}
          onClick={goNext}
          className={nextLook}
        >
          {NEXT_LABEL[step as Exclude<WizardStep, 5>]}
          <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          id="btn-wizard-publish-model"
          data-testid="btn-wizard-publish-model"
          disabled={!canPublish}
          aria-busy={publishing}
          onClick={() => void publish()}
          className="ledger-btn-primary"
        >
          {publishing ? (isDraft ? 'Saving…' : 'Adding…') : isDraft ? 'Save draft' : 'Add model'}
        </button>
      )}
    </footer>
  );
}
