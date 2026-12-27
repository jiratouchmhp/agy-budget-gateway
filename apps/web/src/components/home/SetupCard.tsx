import { Check, Clock3, Flag } from 'lucide-react';
import type { HomeSummaryResponse } from '@agy/shared';
import { Link } from '../../router';
import { allowedViews, canOpenPage, type RouteInput } from '../../routes';
import { useSession, type Session } from '../../session';
import { cn } from '../../utils/cn';
import { Card } from '../ui/Card';
import { DonutChart, formatCount } from '../viz';

export interface SetupStepItem {
  id: string;
  title: string;
  /** What is true now, or why it is worth doing. */
  detail: string;
  done: boolean;
  to: RouteInput | null;
  action: string;
  /** Shows the action shortcut even when the Day-0 step is already active/complete. */
  alwaysShowAction?: boolean;
}

/** The first weeks: one person, or hardly any requests. */
export const isNewInstallation = (home: HomeSummaryResponse) =>
  !home.isPastMonth &&
  home.scope.scopeType === 'org' &&
  (home.adoption.provisionedUsersCount <= 1 || (home.spend.requestCount < 50 && home.changes.previousPeriodUsd === 0));

export function setupSteps(session: Session, requests: number): SetupStepItem[] {
  const { capabilities: c, tree, setupFinished, access, localAuthEnabled } = session;
  const open = (
    page: 'access' | 'budgets' | 'people' | 'models' | 'guardrails' | 'settings',
    view?: string,
  ): RouteInput | null => (canOpenPage(page, access) ? (view ? { page, view } : { page }) : null);

  const hasExternalSso = Boolean(
    c.oidcSsoReady ||
      c.authMode === 'gcp_identity' ||
      c.iapProtected ||
      (c.enabledSsoSources && c.enabledSsoSources.length > 0) ||
      (c.activeIdpProvider !== 'standalone_local' && c.activeIdpProvider !== 'self_serve'),
  );
  const platformSignInActive = !hasExternalSso && (localAuthEnabled || setupFinished);

  const signInStep: SetupStepItem = hasExternalSso
    ? {
        id: 'signin',
        title: 'Corporate sign-in connected',
        detail:
          c.authPosture === 'idp_only' || c.authPosture === 'iap_enforced' || c.authMode === 'gcp_identity'
            ? 'People sign in with their work accounts'
            : 'Corporate SSO connected alongside platform sign-in',
        done: true,
        to: open('access'),
        action: 'Open sign-in',
      }
    : platformSignInActive
      ? {
          id: 'signin',
          title: 'Platform sign-in active',
          detail: 'Connect Google Workspace, Entra ID, Okta, or SAML 2.0 anytime in Identity and access',
          done: true,
          to: open('access'),
          action: 'Connect IdP',
          alwaysShowAction: true,
        }
      : {
          id: 'signin',
          title: 'Connect sign-in',
          detail: 'Connect Google Workspace, Entra ID, Okta, or SAML 2.0 in Identity and access',
          done: false,
          to: open('access'),
          action: 'Open sign-in',
        };

  const capped = (tree?.organizations[0]?.effectiveLimitUsd ?? 0) > 0;
  const units = tree?.organizations[0]?.businessUnits ?? [];
  const teams = units.reduce((n, u) => n + u.teams.length, 0);
  const people = tree?.totals.activeUsers ?? 0;
  const laptop = (c.activeEnrolledDeviceCount ?? 0) > 0 || (c.activePhase1KeyCount ?? 0) > 0;
  const usesDesktopInstaller = c.primaryDistributionChannel === 'desktop_installer';
  const connectParams: Record<string, string> = {
    connect: usesDesktopInstaller ? 'desktop' : 'ide',
  };
  const connectRoute: RouteInput = { page: 'connect', params: connectParams };
  const test =
    access.canTestModels && allowedViews('guardrails', access).some((v) => v.id === 'simulator')
      ? open('guardrails', 'simulator')
      : null;
  const email = c.emailTransport !== undefined && c.emailTransport !== 'none';

  return [
    signInStep,
    {
      id: 'caps',
      title: capped ? 'Budgets configured' : 'Configure budgets',
      detail: capped
        ? `${formatCount(units.length)} ${units.length === 1 ? 'business unit' : 'business units'}, ${formatCount(teams)} ${teams === 1 ? 'team' : 'teams'}`
        : 'Set limits for business units, teams, and users',
      done: capped,
      to: open('budgets'),
      action: 'Open budgets',
    },
    {
      id: 'laptop',
      title: laptop ? 'IDE or CLI connected' : 'Connect your IDE or CLI',
      detail: laptop
        ? usesDesktopInstaller
          ? 'Desktop client is connected to this gateway'
          : 'IDE extension or CLI is connected to this gateway'
        : usesDesktopInstaller
          ? 'Download the desktop installer from Connect tools'
          : 'Install the pre-configured IDE extension and connect from Connect tools',
      done: laptop,
      to: connectRoute,
      action: 'Connect tools',
    },
    {
      id: 'request',
      title: requests > 0 ? 'First request recorded' : 'Send your first request',
      detail:
        requests > 0
          ? 'Requests are flowing through the gateway'
          : laptop
            ? test
              ? 'Send a prompt from your connected tool and verify live usage in My usage or Policy simulator'
              : 'Send a prompt from your connected tool and verify live usage in My usage'
            : test
              ? 'Connect your IDE or CLI first, or run a gateway test in Policy simulator'
              : 'Connect your IDE or CLI from Connect tools, then send your first prompt',
      done: requests > 0,
      to: laptop ? { page: 'me' } : (test ?? connectRoute),
      action: laptop ? 'My usage' : test ? 'Policy simulator' : 'Connect tools',
    },
    {
      id: 'people',
      title: people > 1 ? 'Team members added' : 'Add team members',
      detail: people > 1 ? `${formatCount(people)} active users` : 'Invite users or sync your corporate directory',
      done: people > 1,
      to: open('people'),
      action: 'Invite',
    },
    {
      id: 'email',
      title: email ? 'Email alerts enabled' : 'Enable email alerts',
      detail: email ? 'Budget and anomaly alerts are delivered by email' : 'Email notifications are not configured',
      done: email,
      to: open('settings', 'notifications'),
      action: 'Set up',
    },
  ];
}

export function SetupCard({ steps, primary }: { steps: readonly SetupStepItem[]; primary: boolean }) {
  const { openSetup } = useSession();
  const done = steps.filter((s) => s.done).length;
  return (
    <Card
      span={4}
      wide
      icon={Flag}
      tone="good"
      title={primary ? 'Complete setup' : 'Recommended next steps'}
      finding={`${done} of ${steps.length} done`}
      action={
        openSetup ? (
          <button type="button" onClick={openSetup} className={primary ? 'ledger-btn-primary' : 'ledger-btn-secondary ledger-btn-sm'}>
            Setup guide
          </button>
        ) : null
      }
      testId="home-setup-card"
    >
      <div className="mx-auto w-[108px]">
        <DonutChart
          label="Setup progress"
          parts={[{ id: 'done', label: 'Done', value: done, color: 'var(--good-fill)', display: `${done} of ${steps.length}` }]}
          total={steps.length}
          thickness={11}
          height={108}
          format={formatCount}
          centre={
            <span className="text-title font-semibold">
              {done}/{steps.length}
            </span>
          }
        />
      </div>
      <ol className="mt-2 divide-y divide-line">
        {steps.map((s) => (
          <li key={s.id} data-testid={`setup-step-${s.id}`} className="flex items-center gap-3 py-2">
            <span
              aria-hidden="true"
              className={cn('grid size-7 shrink-0 place-items-center rounded-lg', s.done ? 'bg-good-soft text-good' : 'bg-well text-mid')}
            >
              {s.done ? <Check className="size-3.5" strokeWidth={2} /> : <Clock3 className="size-3.5" strokeWidth={1.75} />}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-small font-semibold text-ink">
                {s.title}
                <span className="sr-only">{s.done ? ', done' : ', to do'}</span>
              </p>
              <p className="text-small text-mid">{s.detail}</p>
            </div>
            {(!s.done || s.alwaysShowAction) && s.to ? (
              <Link to={s.to} className="ledger-btn-secondary ledger-btn-sm shrink-0">
                {s.action}
              </Link>
            ) : null}
          </li>
        ))}
      </ol>
    </Card>
  );
}
