import type { ModelCatalogEntry } from '@agy/shared';
import { Laptop, MessageSquareText, Puzzle, RefreshCw, ShieldCheck } from 'lucide-react';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { CopyButton, CopyRow } from './parts';
import type { LaptopApp, LaptopSignIn } from './types';
import type { PeopleStep } from './usePeopleStep';

type Os = 'macos' | 'linux' | 'windows';

export interface RolloutStep {
  title: string;
  detail: string;
}

export interface WorkstationRolloutPlan {
  heading: string;
  steps: readonly RolloutStep[];
  snippetTitle: string;
  snippetKind: 'message' | 'command';
  copyLabel: string;
  snippet: string;
}

/** Builds the 3-step extension rollout guide and copyable team onboarding message. */
export function buildWorkstationRolloutPlan({
  portal,
}: {
  app?: LaptopApp;
  signIn?: LaptopSignIn;
  os?: Os;
  gateway?: string;
  broker?: string;
  portal: string;
  sampleModelId?: string;
}): WorkstationRolloutPlan {
  return {
    heading: '3-step extension rollout',
    steps: [
      {
        title: `Open ${portal}`,
        detail:
          'Users sign in and download the pre-configured, auto-updating agy-connect.vsix extension.',
      },
      {
        title: 'Connect editor',
        detail:
          'Users click Sign In & Connect inside the Antigravity IDE or VS Code sidebar to pair with short-lived device tokens.',
      },
      {
        title: 'Start coding',
        detail:
          'Antigravity IDE chat, VS Code integrated terminals, and agy CLI route through the gateway automatically — no separate CLI installer needed.',
      },
    ],
    snippetTitle: 'Team onboarding message',
    snippetKind: 'message',
    copyLabel: 'Copy onboarding message',
    snippet: [
      'You now have access to Antigravity through our enterprise gateway. Follow these 3 steps to get started:',
      '',
      `1. Open ${portal}, sign in, and download the pre-configured, auto-updating agy-connect.vsix extension.`,
      '2. Install agy-connect.vsix in Antigravity IDE or VS Code, then click "Sign In & Connect" in the sidebar (or "Connect in Antigravity IDE / VS Code" on the portal).',
      '3. Start coding — Antigravity IDE chat, integrated terminals, and agy CLI route through the gateway automatically with zero saved API keys.',
    ].join('\n'),
  };
}

export function LaptopsCard({
  portal,
  shareLink,
}: {
  people: PeopleStep;
  /** Retained for caller compatibility; extension-only short-lived tokens apply across all deployments. */
  citizen: boolean;
  gateway: string;
  broker: string;
  portal: string;
  /** Where to send people first. */
  shareLink: string;
  /** Optional preloaded model catalog. */
  models?: readonly ModelCatalogEntry[] | null;
}) {
  const plan = buildWorkstationRolloutPlan({ portal });

  return (
    <Card
      testId="onboarding-workstation-kit"
      icon={Laptop}
      title="How devices connect"
      finding="Every developer connects through the single pre-configured, auto-updating **agy-connect.vsix** extension."
      info="Workstations authenticate with short-lived, device-bound tokens — zero static keys on disk and automatic in-IDE updates. IT admins can also push the exact same .vsix via Jamf, Intune, or Ansible under Settings → Workstations & extension."
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip tone="blue" icon={Puzzle}>
            Pre-configured .vsix
          </Chip>
          <Chip tone="good" icon={ShieldCheck}>
            Host-pinned
          </Chip>
          <Chip tone="good" icon={RefreshCw}>
            Auto-updates
          </Chip>
        </div>
      }
    >
      <div className="space-y-5">
        <div data-testid="onboarding-rollout-steps" className="rounded-xl border border-line bg-paper/60 p-4">
          <p className="text-small font-semibold text-ink">{plan.heading}</p>
          <ol className="mt-3 space-y-3">
            {plan.steps.map((step, index) => (
              <li key={step.title} className="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-subtle text-caption font-semibold text-plot"
                >
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-small font-semibold break-words text-ink">{step.title}</p>
                  <p className="mt-0.5 text-small leading-relaxed text-mid">{step.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>

        <div className="overflow-hidden rounded-xl border border-line">
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-head/60 px-3.5 py-2">
            <MessageSquareText className="size-4 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span className="mr-auto text-small font-medium text-ink">{plan.snippetTitle}</span>
            <CopyButton
              id="btn-copy-cli-setup"
              value={plan.snippet}
              label={plan.copyLabel}
              className="ledger-btn-secondary ledger-btn-sm"
            />
          </div>
          <div
            data-testid="onboarding-cli-snippet"
            tabIndex={0}
            className="whitespace-pre-wrap break-words bg-paper px-3.5 py-3 text-small leading-relaxed text-ink"
          >
            {plan.snippet}
          </div>
        </div>

        <CopyRow
          label="User onboarding portal URL"
          value={shareLink || portal}
          copyLabel="Copy link"
          copyTestId="btn-copy-portal-url"
          testId="onboarding-portal-url"
        />
      </div>
    </Card>
  );
}
