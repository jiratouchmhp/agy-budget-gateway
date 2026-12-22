import { Check } from 'lucide-react';
import { Link } from '../../router';
import { canOpenPage, type RouteInput } from '../../routes';
import { useSession } from '../../session';
import { linkClass } from '../ui/Page';

export interface SetupChecklistProps {
  requestCount: number;
}

interface ChecklistStep {
  id: string;
  title: string;
  detail: string;
  done: boolean;
  to: RouteInput | null;
  linkLabel: string;
}

export function SetupChecklist({ requestCount }: SetupChecklistProps) {
  const { capabilities, tree, setupFinished, openSetup, access } = useSession();

  const signInDone =
    setupFinished ||
    capabilities.oidcSsoReady ||
    capabilities.authMode === 'gcp_identity' ||
    (capabilities.activeIdpProvider !== 'standalone_local' &&
      capabilities.activeIdpProvider !== 'self_serve');

  const orgCap = tree?.organizations[0]?.effectiveLimitUsd ?? 0;
  const activeUsers = tree?.totals.activeUsers ?? 0;
  const peopleAndCapsDone = activeUsers > 1 || (activeUsers > 0 && orgCap > 0 && setupFinished);

  const laptopDone = (capabilities.activePhase1KeyCount ?? 0) > 0 || requestCount > 0;
  const firstRequestDone = requestCount > 0;

  const steps: ChecklistStep[] = [
    {
      id: 'signin',
      title: 'Connect sign-in',
      detail: signInDone
        ? 'Sign-in is configured for your organization.'
        : 'Link Google Workspace, Microsoft Entra ID, or Okta so people sign in with work accounts.',
      done: signInDone,
      to: canOpenPage('access', access) ? { page: 'access' } : null,
      linkLabel: 'Open sign-in',
    },
    {
      id: 'people',
      title: 'Add people and budget caps',
      detail: peopleAndCapsDone
        ? `${activeUsers.toLocaleString('en-US')} active ${activeUsers === 1 ? 'person' : 'people'} configured.`
        : 'Set monthly caps for units, teams, and people before rolling out access.',
      done: peopleAndCapsDone,
      to: canOpenPage('budgets', access) ? { page: 'budgets' } : null,
      linkLabel: 'Open budgets',
    },
    {
      id: 'laptop',
      title: 'Connect a laptop',
      detail: laptopDone
        ? 'At least one workstation or key is connected.'
        : 'Open My usage to connect Antigravity on your workstation or share the installer.',
      done: laptopDone,
      to: { page: 'me' },
      linkLabel: 'Open My usage',
    },
    {
      id: 'request',
      title: 'Send a first request',
      detail: firstRequestDone
        ? 'Usage is flowing through the gateway.'
        : 'Run a test prompt to confirm routing, guardrails, and spend tracking work end to end.',
      done: firstRequestDone,
      to: access.canTestModels && canOpenPage('models', access)
        ? { page: 'models', view: 'test' }
        : { page: 'me' },
      linkLabel: access.canTestModels && canOpenPage('models', access) ? 'Test a model' : 'Open My usage',
    },
  ];

  const completedCount = steps.filter((s) => s.done).length;

  return (
    <section aria-labelledby="home-setup-heading" className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h2 id="home-setup-heading" className="text-lead font-semibold text-ink">
            Finish setting up
          </h2>
          <p className="mt-0.5 text-small text-mid">
            {completedCount} of {steps.length} steps complete. Spend charts appear as soon as the
            first request lands.
          </p>
        </div>
        {openSetup ? (
          <button type="button" onClick={openSetup} className="ledger-btn-primary">
            Open setup guide
          </button>
        ) : null}
      </div>

      <ol className="mt-3 divide-y divide-line border-y border-line">
        {steps.map((step, idx) => (
          <li
            key={step.id}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3.5 sm:flex-nowrap"
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span
                aria-hidden="true"
                className={
                  step.done
                    ? 'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-positive-soft text-positive'
                    : 'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-well font-mono-tabular text-caption font-semibold text-mid'
                }
              >
                {step.done ? <Check className="size-3.5" strokeWidth={2.25} /> : idx + 1}
              </span>
              <div className="min-w-0">
                <p className="text-body font-semibold text-ink">
                  {step.title}
                  <span
                    className={
                      step.done
                        ? 'ml-2 text-caption font-medium text-positive'
                        : 'ml-2 text-caption font-medium text-muted'
                    }
                  >
                    {step.done ? 'Done' : 'To do'}
                  </span>
                </p>
                <p className="mt-0.5 text-small text-mid">{step.detail}</p>
              </div>
            </div>
            {!step.done && step.to ? (
              <Link to={step.to} className={`${linkClass} shrink-0 text-body`}>
                {step.linkLabel}
              </Link>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}
